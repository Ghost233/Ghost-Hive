import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openFinalMergeStore } from '../../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { dependencyContentDigest } from '../../plugin/dsh-ghost-hive/lib/artifact-dependency.js'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { DeliveryReuseError, assessDeliveryReuse, createDeliveryReuseService } from '../../plugin/dsh-ghost-hive/lib/reuse/delivery-reuse.js'

const OWNER = 'acme-org'
const REPO = 'service'
const REPO_KEY = `github.com/${OWNER}/${REPO}`
const SOURCE_KEY = `${REPO_KEY}#42`
const CONSUMER_KEY = `${REPO_KEY}#200`
const SHA_CANDIDATE = 'd'.repeat(40)
const SHA_HEAD = 'e'.repeat(40)
const NOW = '2026-12-20T10:00:00.000Z'

function tempDir(t, prefix = 'hive204-r2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function closedIssue(overrides = {}) {
  const issue = {
    key: SOURCE_KEY, number: 42, repoKey: REPO_KEY, owner: OWNER, repo: REPO,
    title: '已完成交付的基础接口', body: '', bodyExcerpt: '',
    state: 'CLOSED', stateReason: 'COMPLETED', url: `https://github.com/${OWNER}/${REPO}/issues/42`,
    closedByPullRequestsReferences: [], artifactRequirements: [], dependencyConditions: [], blockedBy: [],
    ...overrides,
  }
  if (issue.contentDigest === undefined) issue.contentDigest = dependencyContentDigest({ title: issue.title, body: issue.body })
  return issue
}

function setupService(t, { lifecycle = { canAct: () => true } } = {}) {
  const root = tempDir(t)
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const mainPath = path.join(root, 'main')
  fs.mkdirSync(mainPath, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = store.createSpace({ name: '返修核验空间' })
  store.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-main', title: 'main', path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: REPO,
      remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO },
      account: { status: 'verified', login: 'ghost233' },
      devBranch: { name: 'origin/dev' },
    },
  })
  store.setManagerSession({ spaceId: created.id, sessionId: 'session-main-1' })
  const space = store.getSpace(created.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const workspaceRegistry = {
    get: id => id === 'ws-main' ? { id: 'ws-main', path: mainPath, sessionIds: ['session-main-1'] } : undefined,
    list: () => [{ id: 'ws-main', path: mainPath, sessionIds: ['session-main-1'] }],
  }
  const agent = { session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: mainPath } } }
  const make = overrides => createDeliveryReuseService({ stateDir, store, intakeStore, workspaceRegistry, lifecycle, ...overrides })
  return { root, stateDir, mainPath, store, space, intakeStore, workspaceRegistry, agent, make }
}

function expectReuseError(fn, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof DeliveryReuseError, `必须抛 DeliveryReuseError，实际为 ${error?.name}: ${error?.message}`)
    if (code) assert.equal(error.code, code, `错误码不符：${error.message}`)
    return true
  })
}

test('真实 openFinalMergeStore 的 closed 记录按真实 schema 核验并提取 headAfter/candidateCommit/target.branch/PR', t => {
  const dir = tempDir(t)
  const fmStore = openFinalMergeStore(path.join(dir, 'final-merges.json'))
  const intake = { repoKey: REPO_KEY, number: 42, spaceId: 's1' }
  const rec = fmStore.approve({
    spaceId: 's1', intake, releaseId: 'rel-1',
    candidate: { commit: SHA_CANDIDATE },
    target: { branch: 'release/main', head: 'b'.repeat(40), verifiedAt: NOW },
    approvedBy: 'alice',
    instruction: `批准交付 main=${REPO_KEY} repo=${REPO_KEY} candidate=${SHA_CANDIDATE}`,
    source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 9, at: NOW },
  })
  fmStore.recordReceipt(rec.id, { state: 'confirmed', phase: 'merge', prNumber: 501, prUrl: `https://github.com/${OWNER}/${REPO}/pull/501`, head: SHA_HEAD, base: SHA_CANDIDATE, detail: 'merged' })
  fmStore.recordReceipt(rec.id, { state: 'confirmed', phase: 'close', eventId: '12345', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed' })
  const stored = fmStore.getById(rec.id)
  assert.equal(stored.status, 'closed', '前置条件：真实台账记录必须为 closed')

  const issue = closedIssue()
  const reopenedFmStore = openFinalMergeStore(path.join(dir, 'final-merges.json'))
  const verdict = assessDeliveryReuse({ issue, finalMergeStore: reopenedFmStore, expectedCommit: SHA_CANDIDATE, expectedBranch: 'release/main' })
  assert.equal(verdict.reusable, true, '真实 closed finalMergeStore 记录必须可复用：' + JSON.stringify(verdict.gaps))
  assert.ok(verdict.delivered.commits.includes(SHA_HEAD), 'commits 必须包含 merge.headAfter：' + JSON.stringify(verdict.delivered.commits))
  assert.ok(verdict.delivered.commits.includes(SHA_CANDIDATE), 'commits 必须包含 approval.candidateCommit：' + JSON.stringify(verdict.delivered.commits))
  assert.ok(verdict.delivered.candidateCommits.includes(SHA_CANDIDATE), 'candidateCommits 必须包含 approval.candidateCommit')
  assert.ok(verdict.delivered.branches.includes('release/main'), 'branches 必须包含 target.branch：' + JSON.stringify(verdict.delivered.branches))
  assert.ok(verdict.delivered.pullRequests.some(pr => pr.number === 501 && pr.url.endsWith('/pull/501')), '必须提取 fm.merge 的 PR 证据：' + JSON.stringify(verdict.delivered.pullRequests))

  // 反例：只有 merge confirmed、缺少 close confirmed 回执时不得视为已闭单交付
  const dir2 = tempDir(t)
  const fmStore2 = openFinalMergeStore(path.join(dir2, 'final-merges.json'))
  const rec2 = fmStore2.approve({
    spaceId: 's1', intake, releaseId: 'rel-2', candidate: { commit: SHA_CANDIDATE },
    target: { branch: 'release/main', head: 'b'.repeat(40), verifiedAt: NOW }, approvedBy: 'alice',
    instruction: '批准交付', source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 10, at: NOW },
  })
  fmStore2.recordReceipt(rec2.id, { state: 'confirmed', phase: 'merge', prNumber: 502, prUrl: `https://github.com/${OWNER}/${REPO}/pull/502`, head: SHA_HEAD, base: SHA_CANDIDATE, detail: 'merged' })
  const noClose = assessDeliveryReuse({ issue, finalMergeStore: fmStore2, expectedCommit: SHA_CANDIDATE })
  assert.equal(noClose.reusable, false, '缺少 close confirmed 回执不能假定已闭单交付')

  // 反例：merge 回执 head 与 merge.headAfter 不一致时必须拒绝
  const tampered = structuredClone(stored)
  tampered.receipts.find(r => r.phase === 'merge').head = SHA_CANDIDATE
  const tamperVerdict = assessDeliveryReuse({ issue, finalMergeStore: { list: () => [tampered] } })
  assert.equal(tamperVerdict.reusable, false, 'merge 回执 head 与 headAfter 不一致时不得复用')
})

test('真实 apply() 在 ctx 仅提供 get(workspaceRegistry) 时 deliveryReuse.verifyAndRecord 合法主会话可通过', async t => {
  const root = tempDir(t, 'hive204-apply-')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const mainPath = path.join(root, 'main')
  fs.mkdirSync(mainPath, { recursive: true })
  const seedStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = seedStore.createSpace({ name: 'Cordis get 空间' })
  seedStore.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-main', title: 'main', path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: REPO,
      remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO },
      account: { status: 'verified', login: 'ghost233' }, devBranch: { name: 'origin/dev' },
    },
  })
  seedStore.setManagerSession({ spaceId: created.id, sessionId: 'session-main-1' })

  const wsRegistry = {
    get: id => id === 'ws-main' ? { id: 'ws-main', path: mainPath, sessionIds: ['session-main-1'] } : undefined,
    list: () => [{ id: 'ws-main', path: mainPath, sessionIds: ['session-main-1'] }],
  }
  const noop = () => {}
  let lifecycleTool
  const stubs = {
    tools: { register: def => { if (def.name === 'hive_lifecycle') lifecycleTool = def } }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: wsRegistry, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {},
    llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, effect: fn => fn(), reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_d, cb) => cb(ctx),
  }
  assert.equal(ctx.workspaceRegistry, undefined, '前置条件：Cordis 属性上刻意不挂 workspaceRegistry')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const pluginDir = path.resolve(here, '../../plugin/dsh-ghost-hive')
  const pkgCopy = path.join(root, 'pkg')
  fs.cpSync(pluginDir, pkgCopy, { recursive: true, filter: src => path.basename(src) !== 'node_modules' })
  const hostModules = path.join(process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources', 'node_modules')
  fs.symlinkSync(hostModules, path.join(pkgCopy, 'node_modules'), 'dir')
  const mod = await import(pathToFileURL(path.join(pkgCopy, 'index.js')).href)
  const result = mod.apply(ctx, { stateDir })
  await resumeManagement(lifecycleTool, 'session-main-1', mainPath)
  const agent = { session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: mainPath } } }
  const recorded = result.deliveryReuse.verifyAndRecord({ spaceId: created.id, agent, consumerKey: CONSUMER_KEY, issue: closedIssue({ closedByPullRequestsReferences: [{ number: 7, url: `https://github.com/${OWNER}/${REPO}/pull/7`, state: 'MERGED', merged: true, mergedAt: NOW, baseRefName: 'dev', verified: true }] }) })
  assert.equal(recorded.recorded, true, '合法主会话经真实 apply() 写入复用台账必须成功')
})

test('写入路径强制要求合法 agent（拒绝省略 agent 与子代理会话）且不写入磁盘', t => {
  const env = setupService(t)
  const service = env.make()
  const ledgerFile = path.join(env.stateDir, 'delivery-reuse.json')
  const issue = closedIssue({ closedByPullRequestsReferences: [{ number: 7, url: `https://github.com/${OWNER}/${REPO}/pull/7`, state: 'MERGED', merged: true, mergedAt: NOW, baseRefName: 'dev', verified: true }] })
  expectReuseError(() => service.verifyAndRecord({ spaceId: env.space.id, consumerKey: CONSUMER_KEY, issue }), 'MAIN_SESSION_REQUIRED')
  assert.equal(fs.existsSync(ledgerFile), false, '未授权写入不得创建台账文件')
  const subagent = { session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: env.mainPath, origin: 'subagent', parentSession: 'session-main-1' } } }
  expectReuseError(() => service.verifyAndRecord({ spaceId: env.space.id, agent: subagent, consumerKey: CONSUMER_KEY, issue }), 'SPACE_ACCESS_DENIED')
  assert.equal(fs.existsSync(ledgerFile), false)
})

test('多主会话声明冲突时 fail-closed 拒绝（合并 managerSessionId 与全部 intake.mainSessionId）', t => {
  const env = setupService(t)
  const issue = closedIssue({ closedByPullRequestsReferences: [{ number: 7, url: `https://github.com/${OWNER}/${REPO}/pull/7`, state: 'MERGED', merged: true, mergedAt: NOW, baseRefName: 'dev', verified: true }] })
  // space.managerSessionId = session-main-1，但 intake 声明了另一个 mainSessionId = session-other
  const conflictingIntake = { listTakeovers: () => [{ spaceId: env.space.id, mainSessionId: 'session-other' }] }
  const service = env.make({ intakeStore: conflictingIntake })
  expectReuseError(() => service.verifyAndRecord({ spaceId: env.space.id, agent: env.agent, consumerKey: CONSUMER_KEY, issue }), 'MAIN_SESSION_CONFLICT')
  expectReuseError(() => service.verifyAndRecord({ spaceId: env.space.id, agent: { session: { id: 'session-other', header: { cwd: env.mainPath } } }, consumerKey: CONSUMER_KEY, issue }), 'MAIN_SESSION_CONFLICT')
  assert.deepEqual(service.list({ spaceId: env.space.id }), [])

  // 多条 intake 声明互相冲突且没有 managerSessionId 也必须拒绝
  const env2 = setupService(t)
  const multiIntake = { listTakeovers: () => [{ spaceId: env2.space.id, mainSessionId: 'm1' }, { spaceId: env2.space.id, mainSessionId: 'm2' }] }
  const service2 = createDeliveryReuseService({
    stateDir: env2.stateDir, store: env2.store, intakeStore: multiIntake, workspaceRegistry: env2.workspaceRegistry, lifecycle: env2.lifecycle,
  })
  const otherWsAgent = { session: { id: 'm1', header: { cwd: env2.mainPath } } }
  expectReuseError(() => service2.verifyAndRecord({ spaceId: env2.space.id, agent: otherWsAgent, consumerKey: CONSUMER_KEY, issue }), 'MAIN_SESSION_CONFLICT')
})

test('sourceRepoOf 支持任意 host/owner/repo#number（非 github.com）并正确落盘', t => {
  const env = setupService(t)
  const service = env.make()
  const pr = { number: 9, url: 'https://ghe.example/acme/svc/pull/9', state: 'MERGED', merged: true, mergedAt: NOW, baseRefName: 'main', verified: true }
  const gheIssue = closedIssue({ key: 'ghe.example/acme/svc#10', number: 10, repoKey: 'ghe.example/acme/svc', owner: 'acme', repo: 'svc', url: 'https://ghe.example/acme/svc/issues/10', closedByPullRequestsReferences: [pr] })
  const rec = service.verifyAndRecord({ spaceId: env.space.id, agent: env.agent, consumerKey: 'ghe.example/acme/svc#99', issue: gheIssue })
  assert.equal(rec.recorded, true, 'GHE 已交付工单核验通过：' + JSON.stringify(rec.gaps))
  assert.equal(rec.entry.sourceRepoKey, 'ghe.example/acme/svc', 'sourceRepoKey 必须保留完整 host/owner/repo')
  assert.equal(rec.entry.sourceNumber, 10)
  assert.equal(rec.entry.sourceKey, 'ghe.example/acme/svc#10')

  // issue.repoKey 缺省时也必须从 host/owner/repo#number 解析
  const noRepoKeyIssue = { ...gheIssue, repoKey: undefined }
  const direct = assessDeliveryReuse({ issue: noRepoKeyIssue })
  assert.equal(direct.reusable, true, '无 issue.repoKey 时从 key 解析 host/owner/repo 仍可核验：' + JSON.stringify(direct.gaps))
  const rec2 = service.verifyAndRecord({ spaceId: env.space.id, agent: env.agent, consumerKey: 'ghe.example/acme/svc#100', issue: noRepoKeyIssue })
  assert.equal(rec2.entry.sourceRepoKey, 'ghe.example/acme/svc')
})

test('delivery-reuse.json 损坏时抛 INVALID_REUSE_STORE 且绝不覆写历史（仅 ENOENT 视为空）', t => {
  const env = setupService(t)
  const service = env.make()
  const ledgerFile = path.join(env.stateDir, 'delivery-reuse.json')
  // ENOENT：返回空列表
  assert.deepEqual(service.list({ spaceId: env.space.id }), [])

  const issue = closedIssue({ closedByPullRequestsReferences: [{ number: 7, url: `https://github.com/${OWNER}/${REPO}/pull/7`, state: 'MERGED', merged: true, mergedAt: NOW, baseRefName: 'dev', verified: true }] })
  const brokenContents = [
    '{"version":1,"reuses":{',
    JSON.stringify({ version: 1, reuses: 'not-a-map' }),
    JSON.stringify({ version: 1, reuses: [1, 2, 3] }),
    JSON.stringify({ version: 1, reuses: { 'a|b': 'not-an-entry' } }),
    'null',
  ]
  for (const text of brokenContents) {
    fs.writeFileSync(ledgerFile, text)
    expectReuseError(() => service.list({ spaceId: env.space.id }), 'INVALID_REUSE_STORE')
    expectReuseError(() => service.verifyAndRecord({ spaceId: env.space.id, agent: env.agent, consumerKey: CONSUMER_KEY, issue }), 'INVALID_REUSE_STORE')
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), text, '损坏台账原文件必须保持原样，不得覆写销毁历史')
  }
})
