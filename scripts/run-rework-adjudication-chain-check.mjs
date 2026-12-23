#!/usr/bin/env node
// T59c (#84) isolated joint chain: upstream contract change -> downstream
// rework (original issue reopened through a strict one-shot synthetic gh
// fixture, same-origin session incremental repair, unaffected evidence kept)
// -> third failed repair re-review stops the loop -> independent adjudication
// without resetting rounds, without bypassing failed tests, product dispute
// handed to the user. Real git worktrees/bare remote + real node --test
// evidence + real persisted intake/rework/execution/review/adjudication
// stores. No DSH Host, no model, no real GitHub write.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openDownstreamReworkStore } from '../plugin/dsh-ghost-hive/lib/downstream-rework-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES, MAX_REVIEW_ROUNDS } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openAdjudicationStore } from '../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import {
  completeIncrementalRepair,
  downstreamDeliveryGate,
  executeDownstreamRework,
  parseIssueKey,
  planDownstreamRework,
  reworkEvidenceGate,
} from '../plugin/dsh-ghost-hive/lib/downstream-rework.js'
import {
  startIndependentReview,
  submitReviewRound,
  requestExecutorFix,
  resubmitForReview,
  reviewMergeGate,
  reviewEvidenceGate,
} from '../plugin/dsh-ghost-hive/lib/review.js'
import { startAdjudication, submitAdjudication } from '../plugin/dsh-ghost-hive/lib/adjudicate.js'

const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, '..')
const runId = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-rework-adjudication-' + runId + '-'))

function parseArgs(argv) {
  const out = { out: path.join(project, 'docs/evidence/rework-adjudication-chain'), keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}
const options = parseArgs(process.argv.slice(2))

async function run(command, args, opts = {}) {
  return execFileAsync(command, args, { maxBuffer: 16 * 1024 * 1024, ...opts })
}
function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, mode ? { mode } : undefined)
}
const checks = []
let failures = 0
async function check(id, title, fn) {
  try {
    const detail = await fn()
    checks.push({ id, title, status: 'PASS', detail: detail ?? null })
  } catch (error) {
    failures += 1
    checks.push({ id, title, status: 'FAIL', detail: String(error?.message ?? error) })
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
assert.deepEqual = (actual, expected, message) => {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error((message ?? 'not equal') + ': ' + a + ' !== ' + b)
}

const workspace = path.join(root, 'workspace')
const remote = path.join(root, 'remote.git')
const worktree = path.join(root, 'issue-101')
const stateDir = path.join(root, 'state')
const binDir = path.join(root, 'bin')
const ghStatePath = path.join(root, 'gh-state.json')
const ghLogPath = path.join(root, 'gh-calls.jsonl')
const REPO = 'acme-org/service-alpha'
const FULL = 'github.com/' + REPO
const ROOT_KEY = FULL + '#100'
const CHILD_KEY = FULL + '#101'
const SIBLING_KEY = FULL + '#102'
const CONTRACT_TEST = 'node --test tests/contract.test.mjs'
const FEATURE_TEST = 'node --test tests/feature.test.mjs'
const ghFixture = path.join(project, 'scripts/fixtures/fake-gh-rework.mjs')

async function git(args, cwd = workspace) {
  const result = await run('git', args, { cwd })
  return result.stdout.trim()
}

async function runTests(cwd, commands) {
  const results = []
  for (const command of commands) {
    const parsed = command.replace(/^node --test /, '').split(' ').filter(Boolean)
    try {
      const { stdout, stderr } = await run(process.execPath, ['--test', ...parsed], { cwd, timeout: 120_000 })
      results.push({ command, exitCode: 0, output: stdout + stderr })
    } catch (error) {
      results.push({ command, exitCode: typeof error.code === 'number' ? error.code : 1, output: String(error.stdout ?? '') + String(error.stderr ?? '') })
    }
  }
  return results
}

function ghEnv() {
  const env = { ...process.env, GH_STATE: ghStatePath, GH_LOG: ghLogPath }
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[key]
  return env
}
async function gh(args) {
  const result = await run(path.join(binDir, 'gh'), args, { env: ghEnv() })
  return result.stdout.trim()
}
const readGhState = () => JSON.parse(fs.readFileSync(ghStatePath, 'utf8'))
const ghIssue = number => readGhState().issues.find(item => item.repo === REPO && item.number === number)

// Whitelisted one-shot adapter: only the fixture issues listed in GH_STATE can
// be reopened/created, every call lands in the local GH_LOG; no token, no net.
const adapter = {
  async reopenIssue({ issueKey }) {
    const ref = parseIssueKey(issueKey)
    assert(ref && ref.owner + '/' + ref.repo === REPO, 'unexpected issue key ' + issueKey)
    await gh(['issue', 'reopen', String(ref.number), '--repo', REPO])
    const view = JSON.parse(await gh(['issue', 'view', String(ref.number), '--repo', REPO, '--json', 'state,closedAt,url']))
    const issue = ghIssue(ref.number)
    const last = issue.events.at(-1) ?? null
    return { issueKey, state: String(view.state).toLowerCase(), reopenedAt: last?.at ?? null, eventId: last?.id ?? null }
  },
  async createLinkedIssue() {
    throw new Error('chain fixture never creates linked issues')
  },
}

function issueSnapshot(ref, title) {
  return {
    url: 'https://' + ref.repoKey + '/issues/' + ref.number,
    title,
    state: 'OPEN',
    labels: ['ready-for-agent'],
    bodyExcerpt: '## 要构建什么\n夹具工单。',
    bodyTruncated: false,
    updatedAt: '2026-12-22T00:00:00Z',
  }
}

async function setup() {
  fs.mkdirSync(workspace, { recursive: true })
  await git(['init', '-q', '-b', 'main'])
  await git(['config', 'user.name', 'Hive Fixture'])
  await git(['config', 'user.email', 'hive@example.invalid'])
  write(path.join(workspace, 'src/contract.mjs'), 'export const value = 1\n')
  write(path.join(workspace, 'src/unaffected.mjs'), 'export const stable = 42\n')
  write(path.join(workspace, 'tests/unaffected.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { stable } from '../src/unaffected.mjs'",
    "test('unaffected feature', () => { assert.equal(stable, 42) })",
    '',
  ].join('\n'))
  await git(['add', '-A'])
  await git(['commit', '-q', '-m', 'base: contract v1 and unaffected feature'])
  fs.mkdirSync(remote, { recursive: true })
  await run('git', ['init', '-q', '--bare'], { cwd: remote })
  await git(['remote', 'add', 'origin', remote])
  await git(['push', '-q', 'origin', 'main'])
  await git(['worktree', 'add', '-q', '-b', 'issue/101', worktree, 'main'])
  await git(['config', 'user.name', 'Hive Fixture'], worktree)
  await git(['config', 'user.email', 'hive@example.invalid'], worktree)
  // The OLD combined delivery of #101: contract v1 feature plus the original
  // feature whose failure-scene requirement was never really met.
  write(path.join(worktree, 'src/feature.mjs'), 'export function onFailure() { throw new Error("lost scene") }\n')
  write(path.join(worktree, 'tests/feature.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { onFailure } from '../src/feature.mjs'",
    "test('failure keeps scene', () => { assert.equal(onFailure(), null) })",
    '',
  ].join('\n'))
  await git(['add', '-A'], worktree)
  await git(['commit', '-q', '-m', 'issue 101: first merged delivery (contract v1)'], worktree)
  write(ghStatePath, JSON.stringify({
    login: 'alice',
    nextEventId: 90,
    nextIssueNumber: 200,
    issues: [
      { repo: REPO, number: 100, title: 'T59c upstream contract', body: '', state: 'open', closedAt: null, url: 'https://github.com/' + REPO + '/issues/100', events: [] },
      { repo: REPO, number: 101, title: 'T59c downstream', body: '', state: 'closed', closedAt: '2026-12-21T10:00:00Z', url: 'https://github.com/' + REPO + '/issues/101', events: [{ id: '89', event: 'closed', actor: 'alice', at: '2026-12-21T10:00:00Z' }] },
      { repo: REPO, number: 102, title: 'T59c sibling fresh', body: '', state: 'closed', closedAt: '2026-12-21T11:00:00Z', url: 'https://github.com/' + REPO + '/issues/102', events: [{ id: '87', event: 'closed', actor: 'alice', at: '2026-12-21T11:00:00Z' }] },
    ],
  }, null, 2) + '\n')
  write(ghLogPath, '')
  write(path.join(binDir, 'gh'), '#!/bin/sh\nexec "' + process.execPath + '" "' + ghFixture + '" "$@"\n', 0o755)
}

const PLAN = { items: [
  { key: ROOT_KEY, included: true, dependencies: [] },
  { key: CHILD_KEY, included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY] },
  { key: SIBLING_KEY, included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY] },
] }

function seedIntake(store) {
  const space = { id: 'space-1', name: 'Alpha 单仓空间' }
  const rootRef = parseIssueReference(REPO + '#100')
  const childRef = parseIssueReference(REPO + '#101')
  const siblingRef = parseIssueReference(REPO + '#102')
  store.takeOver({ space, ref: rootRef, issue: issueSnapshot(rootRef, 'T59c upstream contract'), sessionId: 'session-main-100' })
  store.takeOverPlan({
    space,
    rootRef,
    rootIssue: issueSnapshot(rootRef, 'T59c upstream contract'),
    plan: { version: 1, items: PLAN.items },
    included: [
      { ref: childRef, issue: issueSnapshot(childRef, 'T59c downstream'), item: { role: 'child', included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY] } },
      { ref: siblingRef, issue: issueSnapshot(siblingRef, 'T59c sibling fresh'), item: { role: 'child', included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY] } },
    ],
    sessionId: 'session-main-100',
  })
  return space
}

async function main() {
  await setup()
  const mainHeadBefore = await git(['rev-parse', 'HEAD'])
  const mainStatusBefore = await git(['status', '--porcelain'])
  const mergedCommit = await git(['rev-parse', 'HEAD'], worktree)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  seedIntake(intakeStore)
  const space = { id: 'space-1', name: 'Alpha 单仓空间' }
  const reworkStore = openDownstreamReworkStore(path.join(stateDir, 'rework.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const adjudicationStore = openAdjudicationStore(path.join(stateDir, 'adjudications.json'))
  const childIntake = intakeStore.getTakeover({ repoKey: FULL, number: 101 })

  // 上游契约改变：#100 第 2 版验收以失败测试形式出现在既有工作树。
  write(path.join(worktree, 'tests/contract.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { value } from '../src/contract.mjs'",
    "test('upstream revision 2 requires the new value', () => { assert.equal(value, 2) })",
    '',
  ].join('\n'))

  const downstream = [
    {
      issueKey: CHILD_KEY, iterationKey: ROOT_KEY, status: 'merged',
      evidence: [
        { id: 'merge-101-r1', kind: 'merge', commit: mergedCommit, mergeCommit: 'f'.repeat(40), requirementRevision: 1, paths: ['src/contract.mjs'] },
        { id: 'delivery-101-r1', kind: 'delivery', requirementRevision: 1, paths: ['src/contract.mjs'] },
        { id: 'review-101-r2', kind: 'review', commit: mergedCommit, requirementRevision: 2, paths: ['src/unaffected.mjs'] },
      ],
      execution: { originalSessionId: 'session-exec-original-101', sessionId: 'session-exec-101', status: 'idle', sessions: [{ sessionId: 'session-exec-101', status: 'idle' }] },
    },
    {
      issueKey: SIBLING_KEY, iterationKey: ROOT_KEY, status: 'merged',
      evidence: [{ id: 'merge-102-r2', kind: 'merge', commit: 'e'.repeat(40), mergeCommit: 'd'.repeat(40), requirementRevision: 2 }],
      execution: { originalSessionId: null, sessionId: 'session-exec-102', status: 'idle', sessions: [] },
    },
  ]

  await check('C01', '一次性目录中的真实 Git 仓、裸远端与真实持久化存储', async () => {
    assert(fs.existsSync(path.join(remote, 'HEAD')), 'bare remote missing')
    assert(fs.existsSync(path.join(worktree, '.git')), 'worktree missing')
    return { root, remote, worktree, stores: ['intakes.json', 'rework.json', 'executions.json', 'reviews.json', 'adjudications.json'] }
  })

  let plan
  await check('C02', '上游契约升到第 2 版：#101 旧组合按版本失效，未受影响证据保留，#102 不受影响', async () => {
    plan = planDownstreamRework({
      spaceId: 'space-1',
      origin: { issueKey: ROOT_KEY, revision: 2 },
      plan: PLAN,
      downstream,
      intakeStore,
      findings: [{ downstreamKey: CHILD_KEY, cause: 'missed-verification', summary: '本轮漏跑第 2 版契约验收。' }],
      now: '2026-12-22T00:00:00.000Z',
    })
    const entry = plan.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(entry, 'no rework entry for #101')
    assert(entry.decision === 'reopen-original' && entry.status === 'pending-reopen', 'unexpected ' + entry.decision + '/' + entry.status)
    assert.deepEqual(entry.invalidatedEvidence.map(item => item.id), ['merge-101-r1', 'delivery-101-r1'])
    assert.deepEqual(entry.preservedEvidence.map(item => item.id), ['review-101-r2'])
    assert(!plan.entries.some(item => item.downstreamKey === SIBLING_KEY), 'fresh sibling was reworked')
    const siblingPreserved = plan.preserved.find(item => item.issueKey === SIBLING_KEY)
    assert(siblingPreserved && siblingPreserved.evidence?.includes('merge-102-r2'), 'sibling evidence not preserved: ' + JSON.stringify(plan.preserved))
    return { invalidated: entry.invalidatedEvidence.map(i => i.id), preserved: entry.preservedEvidence.map(i => i.id), sibling: siblingPreserved }
  })

  await check('C03', '旧组合不再放行：最终交付引用任一失效证据即被门禁阻止', async () => {
    const oldCombo = downstreamDeliveryGate({ entries: plan.entries, finalEvidenceIds: ['merge-101-r1', 'delivery-101-r1', 'review-101-r2'] })
    const mixed = downstreamDeliveryGate({ entries: plan.entries, finalEvidenceIds: ['merge-101-r1', 'merge-102-r2'] })
    assert(oldCombo.allowed === false, 'old combo allowed')
    assert(mixed.allowed === false, 'mixed old+fresh allowed')
    assert(oldCombo.reasons.some(text => text.includes('merge-101-r1')), 'no invalidation reason')
    return { oldCombo: oldCombo.reasons, mixed: mixed.reasons }
  })

  let executed
  await check('C04', '受影响原单经白名单一次性合成 gh 夹具真正重开，回执可核对', async () => {
    executed = await executeDownstreamRework({ store: reworkStore, plan, adapter })
    const record = executed.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(record.status === 'reopened', 'status ' + record.status)
    assert(ghIssue(101).state === 'open', 'synthetic issue 101 not reopened')
    assert(record.reopenReceipt.issueKey === CHILD_KEY && record.reopenReceipt.state === 'open', 'receipt mismatch')
    assert(executed.deliveryGate.allowed === false, 'gate must stay closed while repair is pending')
    // 白名单：夹具名单外的工单重开被严格拒绝，且不留半状态。
    const foreign = await adapter.reopenIssue({ issueKey: FULL + '#999' }).then(() => 'accepted', error => String(error.message))
    assert(foreign !== 'accepted', 'whitelisted fixture reopened a foreign issue')
    const log = fs.readFileSync(ghLogPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert(log.every(item => item.tokenPresent === false || item.tokenPresent === undefined), 'token leaked to fixture')
    return { status: record.status, receipt: record.reopenReceipt, foreignAttempt: foreign, ghCalls: log.length }
  })

  const beforeRuns = await runTests(worktree, [CONTRACT_TEST, FEATURE_TEST, 'node --test tests/unaffected.test.mjs'])
  await check('C05', '增量修正前真实复现：第 2 版契约验收失败，未受影响功能通过', async () => {
    assert(beforeRuns[0].exitCode !== 0, 'contract v2 unexpectedly passed')
    assert(beforeRuns[2].exitCode === 0, 'unaffected failed')
    return { contractExit: beforeRuns[0].exitCode, unaffectedExit: beforeRuns[2].exitCode }
  })

  await check('C06', '同源会话在同一工作树增量修正：契约修复，替换证据可追溯地取代旧 id', async () => {
    const entry = executed.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(entry.session.reused === true && entry.session.sessionId === 'session-exec-101', 'session not reused: ' + JSON.stringify(entry.session))
    write(path.join(worktree, 'src/contract.mjs'), 'export const value = 2\n')
    const afterRuns = await runTests(worktree, [CONTRACT_TEST, 'node --test tests/unaffected.test.mjs'])
    assert(afterRuns[0].exitCode === 0 && afterRuns[1].exitCode === 0, 'incremental repair did not pass: ' + afterRuns.map(r => r.command + '=' + r.exitCode).join(', '))
    await git(['add', '-A'], worktree)
    await git(['commit', '-q', '-m', 'issue 101: incremental contract v2 repair'], worktree)
    const repairedHead = await git(['rev-parse', 'HEAD'], worktree)
    const record = reworkStore.findByDownstream(CHILD_KEY)
    const repaired = completeIncrementalRepair({
      store: reworkStore,
      id: record.id,
      evidence: [{ id: 'merge-101-r2', kind: 'merge', commit: repairedHead, supersedes: 'merge-101-r1', requirementRevision: 2 }],
      summary: '只改 src/contract.mjs；未受影响功能回归通过；第 2 版契约验收真实通过。',
    })
    assert(repaired.status === 'repaired', 'status ' + repaired.status)
    assert(repaired.replacementEvidence[0].supersedes === 'merge-101-r1', 'supersedes link missing')
    assert(repaired.session.originalSessionId === 'session-exec-original-101', 'original session link lost')
    return { sessionId: entry.session.sessionId, originalSessionId: repaired.session.originalSessionId, replacement: repaired.replacementEvidence, repairedHead }
  })

  await check('C07', '返工台账放行新证据组合，但旧组合 id 仍不放行', async () => {
    const record = reworkStore.findByDownstream(CHILD_KEY)
    const fresh = downstreamDeliveryGate({ entries: [record], finalEvidenceIds: ['merge-101-r2', 'review-101-r2'] })
    const old = downstreamDeliveryGate({ entries: [record], finalEvidenceIds: ['merge-101-r1'] })
    assert(fresh.allowed === true, 'replacement combo blocked: ' + fresh.reasons.join('; '))
    assert(old.allowed === false, 'old id allowed after repair')
    assert(reworkEvidenceGate(record).usable === true)
    return { fresh: fresh.allowed, oldAllowed: old.allowed }
  })

  // 注册 #101 的执行登记，让替换候选进入独立审查（真实工作树、真实 HEAD）。
  const baseCommit = await git(['merge-base', 'main', 'HEAD'], worktree)
  const slot = { slotId: 'slot-101', status: 'granted', spaceId: space.id, issueKey: CHILD_KEY }
  const acquired = executionStore.acquireSeat({ space, intake: childIntake, slot })
  executionStore.update(acquired.record.id, next => {
    next.worktreeId = 'worktree-101'
    next.worktreePath = worktree
    next.branch = 'issue/101'
    next.baseCommit = baseCommit
    next.status = 'settled'
    next.sessionId = 'session-exec-101'
    next.originalSessionId = 'session-exec-101'
    next.sessions = [{ sessionId: 'session-exec-101', openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(acquired.record.id, { reason: 'settled:latest-root-turn-ended' })

  const sessionRows = [
    { sessionId: 'session-exec-101', parentSessionId: undefined },
    { sessionId: 'session-exec-original-101', parentSessionId: undefined },
    { sessionId: 'session-reviewer', parentSessionId: undefined },
    { sessionId: 'session-adjudicator', parentSessionId: undefined },
    { sessionId: 'session-main-100', parentSessionId: undefined },
  ]
  const sessionController = { async list() { return { items: sessionRows.map(row => ({ ...row })) } } }
  const reviewer = { sessionId: 'session-reviewer' }
  const adjudicator = { sessionId: 'session-adjudicator' }
  const requirements = {
    source: 'https://github.com/' + REPO + '/issues/101',
    title: 'T59c downstream',
    body: '第 2 版契约要求 value=2；失败时必须保留现场（onFailure 返回 null 而不是抛错）；不得弱化测试绕过失败。',
  }

  const fixDeliveries = []
  const deliver = async payload => {
    fixDeliveries.push({ ...payload, at: new Date().toISOString() })
    return { sessionId: payload.sessionId, outcome: 'accepted' }
  }
  let nativeSeq = 300
  async function nativeRun(command) {
    nativeSeq += 1
    const head = await git(['rev-parse', 'HEAD'], worktree)
    const result = (await runTests(worktree, [command]))[0]
    return { sessionId: 'session-exec-101', seq: nativeSeq, command, exitCode: result.exitCode, cwd: fs.realpathSync(worktree), head, headBefore: head, statusBefore: '' }
  }
  const completedAxes = () => Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 对照原工单与候选提交逐项核对。' }]))

  let reviewResult
  await check('C08', '替换候选进入独立审查：初审与三轮修复复审均附真实失败测试证据', async () => {
    const started = await startIndependentReview({
      space, intake: childIntake, executionStore, reviewStore, adjudicationStore, sessionController,
      executionId: acquired.record.id, reviewer, requirements,
    })
    assert(started.candidate.commit === await git(['rev-parse', 'HEAD'], worktree), 'review candidate mismatch')
    let result = null
    for (let round = 1; round <= MAX_REVIEW_ROUNDS; round += 1) {
      const run = await nativeRun(FEATURE_TEST)
      result = await submitReviewRound({
        reviewStore, reviewId: started.record.id, reviewerSessionId: reviewer.sessionId, axes: completedAxes(),
        findings: [{ id: 'f101-r' + round + '-f1', category: 'requirement-omission', summary: '第 ' + round + ' 轮仍未实现失败现场保留', evidence: 'onFailure 直接抛错，验收项未覆盖。', location: 'src/feature.mjs:1' }],
        tests: [{ command: FEATURE_TEST, summary: '真实测试失败' }],
        nativeTestRuns: [run],
      })
      if (round < MAX_REVIEW_ROUNDS) {
        await requestExecutorFix({ reviewStore, reviewId: started.record.id, deliveryId: 'fix-101-' + round, deliver })
        // 修复轮仍roken：执行者三次尝试都没有让 onFailure 返回 null。
        write(path.join(worktree, 'src/feature.mjs'), 'export function onFailure() { throw new Error("lost scene, attempt ' + round + '") }\n')
        await git(['add', '-A'], worktree)
        await git(['commit', '-q', '-m', 'fix: attempt ' + round + ' still loses the scene'], worktree)
        await resubmitForReview({ reviewStore, reviewId: started.record.id })
      }
    }
    reviewResult = { reviewId: started.record.id, result }
    const record = result.record
    assert(record.status === 'adjudication-required' && result.loopStopped === true, 'loop not stopped: ' + record.status)
    assert(record.rounds.length === 4, 'rounds ' + record.rounds.length)
    assert(record.rounds.every(round => round.tests.length === 1 && round.tests[0].exitCode !== 0), 'a round lacks failing native evidence')
    assert(result.release === false && result.adjudication?.required === true, 'unexpected release/adjudication flag')
    return { status: record.status, rounds: record.rounds.length, roundExits: record.rounds.map(round => round.tests[0].exitCode), fixDeliveries: fixDeliveries.length }
  })

  await check('C09', '不重置轮次、不跳过失败测试：第四轮后拒绝新轮，停止审查证据不可用，旧组合仍不放行', async () => {
    const record = reviewStore.getById(reviewResult.reviewId)
    const extra = await submitReviewRound({
      reviewStore, reviewId: reviewResult.reviewId, reviewerSessionId: reviewer.sessionId, axes: completedAxes(),
      findings: [], tests: [], nativeTestRuns: [],
    }).then(() => 'accepted', error => error.code)
    assert(extra === 'REVIEW_NOT_IN_REVIEW', 'fifth round accepted: ' + extra)
    const gate = reviewEvidenceGate(record, { candidate: record.currentCandidate.commit })
    assert(gate.usable === false && /adjudication-required/.test(gate.reason), 'stopped review evidence usable')
    assert(reviewMergeGate(record).allowed === false, 'merge gate allowed a stopped review')
    const oldAgain = downstreamDeliveryGate({ entries: [reworkStore.findByDownstream(CHILD_KEY)], finalEvidenceIds: ['merge-101-r1'] })
    assert(oldAgain.allowed === false, 'old combo leaked after repair')
    return { fifthRound: extra, evidenceGate: gate.reason, mergeGate: reviewMergeGate(record).reason }
  })

  const handoffs = []
  const handoffDeliver = async payload => {
    handoffs.push({ ...payload, at: new Date().toISOString() })
    return { sessionId: payload.sessionId, outcome: 'accepted' }
  }

  await check('C10', '第三轮未过只引入独立裁定：裁定者独立于双方，产品歧义正式交接总管交用户，无放行无合入', async () => {
    const record = reviewStore.getById(reviewResult.reviewId)
    const negatives = {}
    for (const who of ['session-exec-101', 'session-reviewer']) {
      try { await startAdjudication({ space, intake: childIntake, executionStore, reviewStore, adjudicationStore, sessionController, reviewId: reviewResult.reviewId, adjudicator: { sessionId: who } }); negatives[who] = 'accepted' } catch (error) { negatives[who] = error.code }
    }
    assert.deepEqual(negatives, { 'session-exec-101': 'ADJUDICATOR_NOT_INDEPENDENT', 'session-reviewer': 'ADJUDICATOR_NOT_INDEPENDENT' }, 'party adjudication accepted')
    const opened = await startAdjudication({ space, intake: childIntake, executionStore, reviewStore, adjudicationStore, sessionController, reviewId: reviewResult.reviewId, adjudicator })
    const conclusion = await submitAdjudication({
      space, intake: childIntake, adjudicationStore, reviewStore,
      adjudicationId: opened.record.id, adjudicatorSessionId: adjudicator.sessionId,
      conclusion: 'ambiguous',
      items: [{ round: 1, findingId: null, summary: '「失败时必须保留现场」两种读法互相冲突', basis: '既可读作 onFailure 返回 null，也可读作抛出携带现场信息的错误；执行者与审查者按不同读法修复与拦截。' }],
      evidence: '对照工单正文、四轮候选与真实测试输出：按哪种读法验收都会改变需求；交总管请用户澄清需求原文。',
      handoffDeliver,
    })
    const after = conclusion.record
    assert(after.status === 'escalated' && after.routedTo.role === 'coordinator', 'not escalated to coordinator: ' + after.status)
    assert(after.handoff.status === 'delivered' && after.handoff.sessionId === 'session-main-100', 'handoff not delivered: ' + JSON.stringify(after.handoff))
    assert(handoffs.length === 1 && /HIVE-ADJUDICATION-HANDOFF/.test(handoffs[0].instruction) && /请用户澄清/.test(handoffs[0].instruction), 'handoff record missing')
    assert(/不放行结果、不授权合入、不修改需求、不重置审查轮次、不绕过失败测试/.test(handoffs[0].instruction), 'handoff guard text missing')
    assert(conclusion.releaseAuthorized === false && conclusion.mergeAuthorized === false, 'adjudication authorized release/merge')
    const review = conclusion.review
    assert(review.status === 'adjudication-required' && review.rounds.length === 4, 'rounds reset or review reopened')
    assert(review.rounds.every(round => round.tests[0].exitCode !== 0), 'failing tests were skipped or rewritten')
    return { negatives, adjudication: after.status, handoff: after.handoff, rounds: review.rounds.length, release: conclusion.releaseAuthorized, merge: conclusion.mergeAuthorized }
  })

  const rawDir = path.join(options.out, 'raw')
  fs.mkdirSync(rawDir, { recursive: true })
  write(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
    origin: { issueKey: ROOT_KEY, revision: 2 },
    plan: PLAN,
    downstream: downstream.map(item => ({ issueKey: item.issueKey, status: item.status, evidence: item.evidence.map(e => e.id), execution: item.execution.sessionId })),
    findings: ['missed-verification'],
    adapter: 'strict one-shot synthetic gh (GH_STATE/GH_LOG whitelist); no token, no network',
    review: { requirements: requirements.source, reviewer: reviewer.sessionId, adjudicator: adjudicator.sessionId, coordinator: 'session-main-100' },
  }, null, 2) + '\n')
  write(path.join(rawDir, 'test-before-repair.txt'), beforeRuns.map(r => '$ ' + r.command + '\nexit=' + r.exitCode + '\n' + r.output).join('\n'))
  for (const item of fixDeliveries) write(path.join(rawDir, 'fix-delivery-' + item.deliveryId + '.md'), item.instruction ?? '')
  for (const item of handoffs) write(path.join(rawDir, 'handoff-' + item.role + '-' + item.adjudicationId.slice(0, 13) + '.md'), item.instruction ?? '')
  write(path.join(rawDir, 'gh-calls.jsonl'), fs.readFileSync(ghLogPath))
  write(path.join(rawDir, 'git-log.txt'), await git(['log', '--oneline', '--all', '--decorate']))
  write(path.join(rawDir, 'rework-records.json'), JSON.stringify(reworkStore.list(), null, 2) + '\n')

  await check('C11', '跨项交接证据来自真实台账：重载后返工/审查/裁定记录完整，轮次与失败测试原样保留', async () => {
    const reworkReloaded = openDownstreamReworkStore(path.join(stateDir, 'rework.json'))
    const reviewReloaded = openReviewStore(path.join(stateDir, 'reviews.json'))
    const adjudicationReloaded = openAdjudicationStore(path.join(stateDir, 'adjudications.json'))
    const reworkRecord = reworkReloaded.findByDownstream(CHILD_KEY)
    assert(reworkRecord.status === 'repaired' && reworkRecord.replacementEvidence[0].supersedes === 'merge-101-r1', 'rework ledger lost')
    const review = reviewReloaded.getById(reviewResult.reviewId)
    assert(review.status === 'adjudication-required' && review.rounds.length === 4 && review.rounds.every(round => round.tests[0].exitCode !== 0), 'review ledger changed')
    const adjudications = adjudicationReloaded.list()
    assert(adjudications.length === 1 && adjudications[0].status === 'escalated' && adjudications[0].handoff.status === 'delivered', 'adjudication ledger mismatch')
    assert(fs.existsSync(path.join(rawDir, 'handoff-coordinator-' + adjudications[0].id.slice(0, 13) + '.md')), 'handoff evidence file missing')
    write(path.join(rawDir, 'reviews-final.json'), JSON.stringify(reviewReloaded.list(), null, 2) + '\n')
    write(path.join(rawDir, 'adjudications-final.json'), JSON.stringify(adjudications, null, 2) + '\n')
    return { rework: reworkRecord.status, reviewRounds: review.rounds.length, adjudication: adjudications[0].status, rawDir }
  })

  await check('C12', '主检出不变、未受影响功能回归通过、临时现场回收', async () => {
    const headAfter = await git(['rev-parse', 'HEAD'])
    const statusAfter = await git(['status', '--porcelain'])
    assert(headAfter === mainHeadBefore, 'workspace HEAD changed')
    assert(statusAfter === mainStatusBefore, 'workspace worktree changed')
    const unaffected = (await runTests(worktree, ['node --test tests/unaffected.test.mjs']))[0]
    assert(unaffected.exitCode === 0, 'unaffected regressed')
    return { head: headAfter, clean: statusAfter === '', unaffectedExit: unaffected.exitCode }
  })

  const evidence = {
    task: 'Ghost-Hive#84 T59c · 失效返工与裁定联合链',
    runId,
    runAt: new Date().toISOString(),
    environment: { node: process.version, platform: process.platform, arch: process.arch, git: (await run('git', ['--version'])).stdout.trim() },
    isolation: { root, kept: options.keepTemp, evidenceDir: options.out, realGit: true, syntheticGh: true, realStores: ['intake-store', 'downstream-rework-store', 'execution-store', 'review-store', 'adjudicate-store'], dshHost: false, model: false, realGithubWrites: 0 },
    chain: [
      '上游契约 #100 升第 2 版 → #101 旧组合（merge-101-r1 + delivery-101-r1）按版本失效，review-101-r2 与 #102 保留（C02）',
      '旧组合不再放行：交付门禁阻止任一失效证据 id（C03）',
      '可信台账授权 + 白名单一次性合成 gh 重开原单 #101，回执可核对（C04）',
      '同源会话 session-exec-101 在同一工作树增量修正，替换证据 merge-101-r2 可追溯取代旧 id（C05–C07）',
      '替换候选独立审查：初审 + 三轮修复复审全部附真实失败测试证据，第四轮后循环停止（C08）',
      '不重置轮次、不跳过失败测试：第五轮拒绝、停止审查证据不可用、合入门禁拒绝（C09）',
      '独立裁定：裁定者血缘独立于双方；需求歧义正式交接总管主会话交用户；无放行、无合入、需求不被改写（C10）',
      '跨项交接证据从真实台账持久化记录写出，重载后完整（C11）',
    ],
    checks,
    summary: { total: checks.length, passed: checks.filter(item => item.status === 'PASS').length, failed: failures },
    boundaries: [
      '复用 #44 持久返工证据、#45 实际候选门禁与 #37 隔离裁定回执的生产库模块；本链只补联合缺口，不改库代码。',
      '生产原单重开仅经白名单一次性合成 gh 夹具（GH_STATE/GH_LOG），不启用真实远端写能力；真实 GitHub 零写入。',
      '未启动 DSH Host 或模型；审查/裁定投递与交接使用注入的回环 stub，回执即证据。',
      '未通过或未验证部分：真实 Host 链路的三方血缘与原生回执由 #37 run-adjudication-host-check 覆盖，本链以静态会话列表代替，未重复跑 Host 级用例。',
    ],
  }
  write(path.join(options.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')

  for (const item of checks) process.stdout.write(item.status.padEnd(5) + ' ' + item.id + ' ' + item.title + '\n')
  process.stdout.write('summary: ' + evidence.summary.passed + '/' + evidence.summary.total + ' passed, ' + failures + ' failed\n')
  process.stdout.write('evidence: ' + path.join(options.out, 'evidence.json') + '\n')
  if (!options.keepTemp) fs.rmSync(root, { recursive: true, force: true })
  if (failures > 0) process.exit(1)
}

main().catch(error => {
  process.stderr.write(String(error?.stack ?? error) + '\n')
  process.exit(1)
})
