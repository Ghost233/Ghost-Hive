#!/usr/bin/env node
// T35 isolated check: real Git repository + bare remote + real intake/rework
// stores + a strict synthetic gh. No DSH Host, no model, no real GitHub write.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openDownstreamReworkStore } from '../plugin/dsh-ghost-hive/lib/downstream-rework-store.js'
import {
  completeIncrementalRepair,
  downstreamDeliveryGate,
  executeDownstreamRework,
  parseIssueKey,
  planDownstreamRework,
  reworkEvidenceGate,
} from '../plugin/dsh-ghost-hive/lib/downstream-rework.js'

const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, '..')
const runId = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-downstream-rework-' + runId + '-'))
const checks = []
let failures = 0

function parseArgs(argv) {
  const out = { out: path.join(project, 'docs/evidence/downstream-rework'), keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

const options = parseArgs(process.argv.slice(2))

async function run(command, args, options = {}) {
  return execFileAsync(command, args, { maxBuffer: 1024 * 1024 * 16, ...options })
}

function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, mode ? { mode } : undefined)
}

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
  if (a !== b) throw new Error(message ?? ('not equal: ' + a + ' !== ' + b))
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
const UNAUTHORIZED_KEY = FULL + '#103'

async function git(args, cwd = workspace) {
  const result = await run('git', args, { cwd })
  return result.stdout.trim()
}

async function setup() {
  fs.mkdirSync(workspace, { recursive: true })
  await git(['init', '-q', '-b', 'main'])
  await git(['config', 'user.name', 'Hive Fixture'])
  await git(['config', 'user.email', 'hive@example.invalid'])
  write(path.join(workspace, 'src/affected.mjs'), 'export const value = 1\n')
  write(path.join(workspace, 'src/unaffected.mjs'), 'export const stable = 42\n')
  write(path.join(workspace, 'tests/affected.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { value } from '../src/affected.mjs'",
    "test('affected feature stays available', () => { assert.ok(value >= 1) })",
    '',
  ].join('\n'))
  write(path.join(workspace, 'tests/unaffected.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { stable } from '../src/unaffected.mjs'",
    "test('unaffected feature', () => { assert.equal(stable, 42) })",
    '',
  ].join('\n'))
  await git(['add', '-A'])
  await git(['commit', '-q', '-m', 'base: affected v1 and unaffected feature'])
  fs.mkdirSync(remote, { recursive: true })
  await run('git', ['init', '-q', '--bare'], { cwd: remote })
  await git(['remote', 'add', 'origin', remote])
  await git(['push', '-q', 'origin', 'main'])
  await git(['worktree', 'add', '-q', '-b', 'issue/101', worktree, 'main'])
  await git(['config', 'user.name', 'Hive Fixture'], worktree)
  await git(['config', 'user.email', 'hive@example.invalid'], worktree)
  write(path.join(worktree, 'src/feature.mjs'), 'export const feature = true\n')
  await git(['add', '-A'], worktree)
  await git(['commit', '-q', '-m', 'issue 101: first merged delivery'], worktree)

  const login = 'alice'
  const ghState = {
    login,
    nextEventId: 90,
    nextIssueNumber: 200,
    issues: [
      { repo: REPO, number: 100, title: 'T35 root', body: '', state: 'open', closedAt: null, url: 'https://github.com/' + REPO + '/issues/100', events: [] },
      { repo: REPO, number: 101, title: 'T35 downstream', body: '', state: 'closed', closedAt: '2026-12-21T10:00:00Z', url: 'https://github.com/' + REPO + '/issues/101', events: [{ id: '89', event: 'closed', actor: login, at: '2026-12-21T10:00:00Z' }] },
      { repo: REPO, number: 103, title: 'untrusted downstream', body: '', state: 'closed', closedAt: '2026-12-21T10:00:00Z', url: 'https://github.com/' + REPO + '/issues/103', events: [{ id: '88', event: 'closed', actor: login, at: '2026-12-21T10:00:00Z' }] },
    ],
  }
  write(ghStatePath, JSON.stringify(ghState, null, 2) + '\n')
  write(ghLogPath, '')
  const fixture = path.join(project, 'scripts/fixtures/fake-gh-rework.mjs')
  write(path.join(binDir, 'gh'), '#!/bin/sh\nexec "' + process.execPath + '" "' + fixture + '" "$@"\n', 0o755)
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

function readGhState() {
  return JSON.parse(fs.readFileSync(ghStatePath, 'utf8'))
}

function ghIssue(number) {
  return readGhState().issues.find(item => item.repo === REPO && item.number === number)
}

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
  async createLinkedIssue({ title, body }) {
    const bodyFile = path.join(root, 'new-issue-body.md')
    write(bodyFile, body)
    const url = await gh(['issue', 'create', '--repo', REPO, '--title', title, '--body-file', bodyFile])
    const issue = readGhState().issues.find(item => item.url === url)
    assert(issue, 'synthetic gh did not record the created issue')
    return { repoKey: FULL, number: issue.number, url }
  },
}

function issueSnapshot(ref) {
  return {
    url: 'https://' + ref.repoKey + '/issues/' + ref.number,
    title: '工单 ' + ref.number,
    state: 'OPEN',
    labels: ['ready-for-agent'],
    bodyExcerpt: '## 要构建什么\n夹具工单。',
    bodyTruncated: false,
    updatedAt: '2026-12-22T00:00:00Z',
  }
}

function seedIntake(store) {
  const space = { id: 'space-1', name: 'Alpha 单仓空间' }
  const rootRef = parseIssueReference(REPO + '#100')
  const childRef = parseIssueReference(REPO + '#101')
  store.takeOver({ space, ref: rootRef, issue: issueSnapshot(rootRef), sessionId: 'session-main' })
  store.takeOverPlan({
    space,
    rootRef,
    rootIssue: issueSnapshot(rootRef),
    plan: { version: 1, items: [
      { key: ROOT_KEY, included: true, dependencies: [] },
      { key: CHILD_KEY, included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY] },
      { key: UNAUTHORIZED_KEY, included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY] },
    ] },
    included: [
      { ref: childRef, issue: issueSnapshot(childRef), item: { role: 'child', included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY] } },
    ],
    sessionId: 'session-main',
  })
  return space
}

const PLAN = { items: [
  { key: ROOT_KEY, included: true, dependencies: [] },
  { key: CHILD_KEY, included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY] },
  { key: UNAUTHORIZED_KEY, included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY] },
] }

async function main() {
  await setup()
  const mainHeadBefore = await git(['rev-parse', 'HEAD'])
  const mainStatusBefore = await git(['status', '--porcelain'])
  const mergedCommit = await git(['rev-parse', 'HEAD'], worktree)
  const intakePath = path.join(stateDir, 'intakes.json')
  const intakeStore = openIntakeStore(intakePath)
  seedIntake(intakeStore)
  const reworkPath = path.join(stateDir, 'rework.json')
  const reworkStore = openDownstreamReworkStore(reworkPath)

  // The new upstream requirement arrives as a failing acceptance test in the
  // existing worktree: the old round never verified it.
  write(path.join(worktree, 'tests/affected-v2.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { value } from '../src/affected.mjs'",
    "test('upstream revision 2 requires the new value', () => { assert.equal(value, 2) })",
    '',
  ].join('\n'))

  const downstream = [
    {
      issueKey: CHILD_KEY, iterationKey: ROOT_KEY, status: 'merged',
      evidence: [
        { id: 'merge-101-r1', kind: 'merge', commit: mergedCommit, mergeCommit: 'f'.repeat(40), requirementRevision: 1, paths: ['src/affected.mjs'] },
        { id: 'unaffected-review-r2', kind: 'review', commit: mergedCommit, requirementRevision: 2, paths: ['src/unaffected.mjs'] },
      ],
      execution: { originalSessionId: 'session-exec-original', sessionId: 'session-exec-101', status: 'idle', sessions: [{ sessionId: 'session-exec-101', status: 'idle' }] },
    },
    {
      issueKey: UNAUTHORIZED_KEY, iterationKey: ROOT_KEY, status: 'merged',
      evidence: [{ id: 'merge-103-r1', kind: 'merge', commit: 'e'.repeat(40), mergeCommit: 'd'.repeat(40), requirementRevision: 1 }],
      execution: { originalSessionId: null, sessionId: 'session-103', status: 'idle', sessions: [] },
    },
  ]

  let plan
  await check('R01', '真实 Git 仓、裸远端与独立工作树在一次性目录中', async () => {
    assert(fs.existsSync(path.join(remote, 'HEAD')), 'bare remote missing')
    assert(fs.existsSync(path.join(worktree, '.git')), 'worktree missing')
    return { root, remote, worktree }
  })

  await check('R02', '可信上游 #100 升到第 2 版：闭包内已合入下游 #101 被识别为失效', async () => {
    plan = planDownstreamRework({
      spaceId: 'space-1',
      origin: { issueKey: ROOT_KEY, revision: 2 },
      plan: PLAN,
      downstream,
      intakeStore,
      findings: [{ downstreamKey: CHILD_KEY, cause: 'missed-verification', summary: '本轮漏跑第 2 版验收。' }],
      now: '2026-12-22T00:00:00.000Z',
    })
    const entry = plan.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(entry, 'no rework entry for #101')
    assert(entry.decision === 'reopen-original', 'decision ' + entry.decision)
    assert(entry.status === 'pending-reopen', 'status ' + entry.status)
    assert.deepEqual(entry.invalidatedEvidence.map(item => item.id), ['merge-101-r1'])
    assert.deepEqual(entry.preservedEvidence.map(item => item.id), ['unaffected-review-r2'])
    return { closure: plan.closure, decision: entry.decision, invalidated: entry.invalidatedEvidence.map(item => item.id), preserved: entry.preservedEvidence.map(item => item.id) }
  })

  await check('R03', '沿用可用的原执行会话做增量修正，并保留原会话关联', async () => {
    const entry = plan.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(entry.session.reused === true, 'session not reused')
    assert(entry.session.sessionId === 'session-exec-101', 'wrong session ' + entry.session.sessionId)
    assert(entry.repair.mode === 'incremental')
    return { sessionId: entry.session.sessionId, originalSessionId: entry.session.originalSessionId, repair: entry.repair }
  })

  await check('R04', '失效证据阻断最终交付，即使另有未受影响证据', async () => {
    const gate = downstreamDeliveryGate({ entries: plan.entries, finalEvidenceIds: ['merge-101-r1', 'unaffected-review-r2'] })
    assert(gate.allowed === false, 'gate unexpectedly allowed')
    assert(gate.reasons.some(text => text.includes('merge-101-r1')) || gate.reasons.some(text => text.includes(CHILD_KEY)), 'no invalidation reason')
    return gate
  })

  await check('R05', '无可信台账授权时拒绝重开（#103 不在台账）', async () => {
    const entry = plan.entries.find(item => item.downstreamKey === UNAUTHORIZED_KEY)
    assert(entry, 'no entry for #103')
    assert(entry.status === 'blocked', 'status ' + entry.status)
    assert(String(entry.blockedReason).includes('SCOPE_NOT_TRUSTED'), entry.blockedReason)
    return { status: entry.status, blockedReason: entry.blockedReason }
  })

  let executed
  await check('R06', '经合成 gh 真正重开 #101，回执可核对且事件归因到 alice', async () => {
    executed = await executeDownstreamRework({ store: reworkStore, plan, adapter })
    const record = executed.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(record.status === 'reopened', 'status ' + record.status)
    assert(ghIssue(101).state === 'open', 'synthetic issue 101 not reopened')
    assert(record.reopenReceipt.eventId === '90', 'unexpected event id ' + record.reopenReceipt.eventId)
    assert(executed.deliveryGate.allowed === false, 'gate must stay closed while repair is pending')
    return { status: record.status, receipt: record.reopenReceipt, remoteState: ghIssue(101).state }
  })

  const testsBefore = await run(process.execPath, ['--test', 'tests/affected.test.mjs', 'tests/affected-v2.test.mjs', 'tests/unaffected.test.mjs'], { cwd: worktree }).then(r => ({ code: 0, out: r.stdout }), e => ({ code: e.code ?? 1, out: String(e.stdout ?? '') + String(e.stderr ?? '') }))
  const unaffectedBefore = await run(process.execPath, ['--test', 'tests/unaffected.test.mjs'], { cwd: worktree }).then(() => 0, e => e.code ?? 1)
  await check('R07', '复现失效：第 2 版验收在修复前失败，未受影响功能仍然通过', async () => {
    assert(testsBefore.code !== 0, 'new acceptance unexpectedly passed before repair')
    assert(unaffectedBefore === 0, 'unaffected feature failed before repair')
    return { testExitCode: testsBefore.code, unaffectedExitCode: unaffectedBefore }
  })

  write(path.join(worktree, 'src/affected.mjs'), 'export const value = 2\n')
  const testsAfter = await run(process.execPath, ['--test', 'tests/affected.test.mjs', 'tests/affected-v2.test.mjs', 'tests/unaffected.test.mjs'], { cwd: worktree }).then(r => ({ code: 0, out: r.stdout }), e => ({ code: e.code ?? 1, out: String(e.stdout ?? '') + String(e.stderr ?? '') }))
  const repairedHead = await git(['rev-parse', 'HEAD'], worktree)
  let repaired
  await check('R08', '在同一工作树增量修正后，受影响与未受影响功能全部通过', async () => {
    assert(testsAfter.code === 0, 'tests still fail: ' + testsAfter.out.slice(-800))
    const record = reworkStore.findByDownstream(CHILD_KEY)
    repaired = completeIncrementalRepair({
      store: reworkStore,
      id: record.id,
      evidence: [{ id: 'merge-101-r2', kind: 'merge', commit: repairedHead, supersedes: 'merge-101-r1', requirementRevision: 2 }],
      summary: '只改 src/affected.mjs；未受影响功能回归通过。',
    })
    assert(repaired.status === 'repaired', 'status ' + repaired.status)
    return { testExitCode: testsAfter.code, status: repaired.status, replacement: repaired.replacementEvidence }
  })

  await check('R09', '替换证据放行新候选，但旧证据 id 仍不能出现在最终交付中', async () => {
    const allowed = downstreamDeliveryGate({ entries: [repaired], finalEvidenceIds: ['merge-101-r2', 'unaffected-review-r2'] })
    const old = downstreamDeliveryGate({ entries: [repaired], finalEvidenceIds: ['merge-101-r1'] })
    assert(allowed.allowed === true, 'replacement evidence still blocked: ' + allowed.reasons.join('; '))
    assert(old.allowed === false, 'old evidence was allowed')
    assert(reworkEvidenceGate(repaired).usable === true)
    return { replacementGate: allowed, oldEvidenceGate: old }
  })

  await check('R10', '独立新需求只建关联单，不重开原单，旧成果保留', async () => {
    const next = planDownstreamRework({
      spaceId: 'space-1', origin: { issueKey: ROOT_KEY, revision: 2 }, plan: PLAN, downstream, intakeStore,
      findings: [{ downstreamKey: CHILD_KEY, cause: 'new-requirement', summary: '希望增加导出格式。' }],
    })
    const entry = next.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(entry.decision === 'new-linked-issue', 'decision ' + entry.decision)
    assert(entry.reopen === null, 'new requirement reopened the original issue')
    assert(entry.preservedEvidence.some(item => item.id === 'merge-101-r1'), 'old evidence not preserved')
    const executedNew = await executeDownstreamRework({ store: reworkStore, plan: next, adapter })
    const record = executedNew.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(record.status === 'new-issue-recorded', 'status ' + record.status)
    assert(Number.isSafeInteger(record.linkedIssueReceipt.number), 'no new issue number')
    return { decision: entry.decision, receipt: record.linkedIssueReceipt }
  })

  await check('R11', '交付后新缺陷同样走新关联单，不重复重开', async () => {
    const next = planDownstreamRework({
      spaceId: 'space-1', origin: { issueKey: ROOT_KEY, revision: 3 }, plan: PLAN, downstream, intakeStore,
      findings: [{ downstreamKey: CHILD_KEY, cause: 'post-delivery-defect', summary: '交付后发现空指针。' }],
    })
    const entry = next.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(entry.decision === 'new-linked-issue', 'decision ' + entry.decision)
    const before = ghIssue(101).events.length
    const executedNew = await executeDownstreamRework({ store: reworkStore, plan: next, adapter })
    const record = executedNew.entries.find(item => item.downstreamKey === CHILD_KEY)
    assert(record.status === 'new-issue-recorded', 'status ' + record.status)
    assert(ghIssue(101).events.length === before, 'original issue was reopened again')
    return { decision: entry.decision, receipt: record.linkedIssueReceipt }
  })

  await check('R12', '持久化重载后返工记录与原会话关联完整', async () => {
    const reloaded = openDownstreamReworkStore(reworkPath)
    const records = reloaded.listByOrigin(ROOT_KEY)
    assert(records.length >= 3, 'expected at least three records, got ' + records.length)
    const first = records.find(item => item.invalidatedEvidence.some(ev => ev.id === 'merge-101-r1'))
    assert(first.session.sessionId === 'session-exec-101', 'session lost')
    assert(first.replacementEvidence.some(item => item.supersedes === 'merge-101-r1'), 'replacement lost')
    return { records: records.length, statuses: records.map(item => item.status) }
  })

  await check('R13', '主检出与未受影响功能保持不变', async () => {
    const headAfter = await git(['rev-parse', 'HEAD'])
    const statusAfter = await git(['status', '--porcelain'])
    assert(headAfter === mainHeadBefore, 'workspace HEAD changed')
    assert(statusAfter === mainStatusBefore, 'workspace worktree changed: ' + statusAfter)
    const unaffectedAfter = await run(process.execPath, ['--test', 'tests/unaffected.test.mjs'], { cwd: worktree }).then(() => 0, e => e.code ?? 1)
    assert(unaffectedAfter === 0, 'unaffected feature regressed')
    return { head: headAfter, clean: statusAfter === '', unaffectedExitCode: unaffectedAfter }
  })

  const evidenceDir = options.out
  const rawDir = path.join(evidenceDir, 'raw')
  fs.mkdirSync(rawDir, { recursive: true })
  write(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
    origin: { issueKey: ROOT_KEY, revision: 2 },
    plan: PLAN,
    downstream,
    findings: ['missed-verification', 'new-requirement', 'post-delivery-defect'],
    trustedLedger: [ROOT_KEY, CHILD_KEY],
    untrustedLedger: [UNAUTHORIZED_KEY],
    adapter: 'strict synthetic gh (GH_STATE/GH_LOG); no token, no network',
  }, null, 2) + '\n')
  write(path.join(rawDir, 'gh-calls.jsonl'), fs.readFileSync(ghLogPath))
  write(path.join(rawDir, 'git-log.txt'), await git(['log', '--oneline', '--all', '--decorate']))
  write(path.join(rawDir, 'test-before.txt'), testsBefore.out)
  write(path.join(rawDir, 'test-after.txt'), testsAfter.out)
  write(path.join(rawDir, 'rework-records.json'), JSON.stringify(reworkStore.list(), null, 2) + '\n')

  const evidence = {
    task: 'Ghost-Hive#44 T35 · 下游失效后返工',
    runId,
    runAt: new Date().toISOString(),
    environment: { node: process.version, platform: process.platform, arch: process.arch, git: (await run('git', ['--version'])).stdout.trim() },
    isolation: { root, kept: options.keepTemp, evidenceDir, realGit: true, syntheticGh: true, realStores: ['intake-store', 'downstream-rework-store'], dshHost: false, model: false, realGithubWrites: 0 },
    checks,
    summary: { total: checks.length, passed: checks.filter(item => item.status === 'PASS').length, failed: failures },
    boundaries: [
      '未启动 DSH Host 或模型；本检查只驱动生产库模块与真实 Git/存储。',
      '使用严格合成 gh（只支持登录核对、issue view/reopen/create），真实 GitHub 零写入。',
      '重开与建单通过注入适配器执行；生产 Host 的 gh 适配器接线不在本检查内。',
      '不驱动浏览器 UI；不做跨进程并发写同一存储。',
    ],
  }
  write(path.join(evidenceDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')

  for (const item of checks) process.stdout.write(item.status.padEnd(5) + ' ' + item.id + ' ' + item.title + '\n')
  process.stdout.write('summary: ' + evidence.summary.passed + '/' + evidence.summary.total + ' passed, ' + failures + ' failed\n')
  process.stdout.write('evidence: ' + path.join(evidenceDir, 'evidence.json') + '\n')
  if (!options.keepTemp) fs.rmSync(root, { recursive: true, force: true })
  if (failures > 0) process.exit(1)
}

main().catch(error => {
  process.stderr.write(String(error?.stack ?? error) + '\n')
  process.exit(1)
})
