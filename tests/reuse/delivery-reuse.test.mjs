import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { dependencyContentDigest } from '../../plugin/dsh-ghost-hive/lib/artifact-dependency.js'
import {
  DeliveryReuseError,
  assessDeliveryReuse,
  createDeliveryReuseService,
} from '../../plugin/dsh-ghost-hive/lib/reuse/delivery-reuse.js'

const OWNER = 'acme-org'
const REPO = 'service'
const REPO_KEY = `github.com/${OWNER}/${REPO}`
const SOURCE_KEY = `${REPO_KEY}#42`
const CONSUMER_KEY = `${REPO_KEY}#200`
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_M = 'c'.repeat(40)

function tempDir(t, prefix = 'hive204-reuse-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function closedIssue(overrides = {}) {
  const issue = {
    key: SOURCE_KEY,
    number: 42,
    repoKey: REPO_KEY,
    owner: OWNER,
    repo: REPO,
    title: '已完成交付的基础接口',
    body: '',
    bodyExcerpt: '',
    state: 'CLOSED',
    stateReason: 'COMPLETED',
    url: `https://github.com/${OWNER}/${REPO}/issues/42`,
    closedByPullRequestsReferences: [{
      number: 7, url: `https://github.com/${OWNER}/${REPO}/pull/7`,
      state: 'MERGED', merged: true, mergedAt: '2026-12-20T10:00:00.000Z',
      baseRefName: 'dev', verified: true, repoKey: REPO_KEY,
    }],
    artifactRequirements: [],
    dependencyConditions: [],
    blockedBy: [],
    ...overrides,
  }
  if (issue.contentDigest === undefined) issue.contentDigest = dependencyContentDigest({ title: issue.title, body: issue.body })
  return issue
}

function ledgerSources({ spaceId = 'space-1' } = {}) {
  const integrationSettleStore = {
    list: () => [{
      id: 'settle-1', status: 'closed', spaceId, issueKey: SOURCE_KEY, repoKey: REPO_KEY, number: 42,
      integrationMergeId: 'merge-1', iterationId: 'iter-1', executionPrId: 'epr-1',
      candidateCommit: SHA_A, mergeCommit: SHA_M, branch: 'dev',
      close: { state: 'closed', eventId: '9901', actor: 'ghost233', closedAt: '2026-12-20T10:01:00.000Z', readBackAt: '2026-12-20T10:02:00.000Z' },
    }],
  }
  const integrationMergeStore = {
    list: () => [{
      id: 'merge-1', status: 'merged', spaceId, iterationId: 'iter-1', executionPrId: 'epr-1',
      candidateCommit: SHA_A, baseBranch: 'dev', issueKey: SOURCE_KEY, repoKey: REPO_KEY, number: 42,
      merge: { commit: SHA_M, mergedAt: '2026-12-20T09:59:00.000Z' },
    }],
  }
  return { integrationSettleStore, integrationMergeStore }
}

function setupService(t, { lifecycle = { canAct: () => true } } = {}) {
  const root = tempDir(t, 'hive204-svc-')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const mainPath = path.join(root, 'main')
  fs.mkdirSync(mainPath, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = store.createSpace({ name: '复用门禁空间' })
  const bound = store.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-main', title: 'main', path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: REPO,
      remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO },
      account: { status: 'verified', login: 'ghost233' },
      devBranch: { name: 'origin/dev' },
    },
  })
  const space = store.getSpace(bound.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const workspaceRegistry = {
    get: id => id === 'ws-main' ? { id: 'ws-main', path: mainPath, sessionIds: ['session-main-1'] } : undefined,
    list: () => [{ id: 'ws-main', path: mainPath, sessionIds: ['session-main-1'] }],
  }
  const agent = { session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: mainPath } } }
  const strangerAgent = { session: { id: 'session-outsider', header: { id: 'session-outsider', cwd: mainPath } } }
  const make = overrides => createDeliveryReuseService({
    stateDir, store, intakeStore, workspaceRegistry, lifecycle, ...overrides,
  })
  return { root, stateDir, mainPath, store, space, intakeStore, workspaceRegistry, agent, strangerAgent, lifecycle, make }
}

test('AC1：证据、版本（分支/提交/产物）与本次需求一致时直接复用，列出已核实证据', t => {
  const byPr = assessDeliveryReuse({ issue: closedIssue(), expectedBranch: 'dev' })
  assert.equal(byPr.reusable, true)
  assert.equal(byPr.decision, 'reuse')
  assert.deepEqual(byPr.gaps, [])
  assert.ok(byPr.delivered.branches.includes('dev'))
  assert.equal(byPr.delivered.pullRequests.length, 1)

  const sources = ledgerSources()
  const record = { spaceId: 'space-1', repoKey: REPO_KEY, number: 42 }
  const byCommit = assessDeliveryReuse({ issue: closedIssue(), record, ...sources, expectedCommit: SHA_A })
  assert.equal(byCommit.reusable, true, '匹配候选提交时必须复用：' + JSON.stringify(byCommit.gaps))
  assert.ok(byCommit.delivered.candidateCommits.includes(SHA_A))
  assert.ok(byCommit.delivered.mergeCommits.includes(SHA_M))

  const repoPath = tempDir(t)
  const SOURCE_DIGEST = 'c'.repeat(64)
  const manifest = { name: 'svc-api', version: '2.1.0', exports: ['createThing'], sourceContentDigest: SOURCE_DIGEST }
  fs.writeFileSync(path.join(repoPath, 'artifact.json'), JSON.stringify(manifest))
  const digest = createHash('sha256').update(fs.readFileSync(path.join(repoPath, 'artifact.json'))).digest('hex')
  const withArtifact = closedIssue({ body: `Hive-Artifact: name=svc-api path=artifact.json digest=sha256:${digest}` })
  withArtifact.artifactDeclarations = undefined
  withArtifact.contentDigest = SOURCE_DIGEST
  const byArtifact = assessDeliveryReuse({
    issue: withArtifact, repoPath,
    requirements: [{ dependencyKey: SOURCE_KEY, name: 'svc-api', version: '2.1.0', export: 'createThing' }],
  })
  assert.equal(byArtifact.reusable, true, '产物版本与接口匹配必须可复用：' + JSON.stringify(byArtifact.gaps))
  assert.ok(byArtifact.delivered.artifactVersions.includes('svc-api@2.1.0'))
})

test('AC1 版本不符 / 证据不足 / 非完成关闭 / 范围取消：明确列出缺口，绝不假定已满足', t => {
  const sources = ledgerSources()
  const mismatch = assessDeliveryReuse({ issue: closedIssue(), record: { spaceId: 'space-1' }, ...sources, expectedCommit: SHA_B })
  assert.equal(mismatch.reusable, false)
  assert.equal(mismatch.decision, 'gap')
  assert.ok(mismatch.gaps.some(g => g.includes(SHA_B)), '缺口必须点名要求提交：' + JSON.stringify(mismatch.gaps))

  const commitWithoutEvidence = assessDeliveryReuse({ issue: closedIssue(), expectedCommit: SHA_A })
  assert.equal(commitWithoutEvidence.reusable, false, '仅有 PR 合入但无法核实具体提交 SHA 时，不能假定符合指定提交')

  const notPlanned = assessDeliveryReuse({ issue: closedIssue({ stateReason: 'NOT_PLANNED' }) })
  assert.equal(notPlanned.reusable, false)
  assert.ok(notPlanned.gaps.some(g => g.includes('NOT_PLANNED') || g.includes('关闭原因')))

  const unknownReason = assessDeliveryReuse({ issue: closedIssue({ stateReason: null }) })
  assert.equal(unknownReason.reusable, false)

  const unverifiedPr = assessDeliveryReuse({
    issue: closedIssue({ closedByPullRequestsReferences: [{ number: 7, url: 'https://github.com/acme-org/service/pull/7', state: 'MERGED', merged: true, mergedAt: '2026-12-20T10:00:00.000Z', baseRefName: 'dev', verified: false }] }),
  })
  assert.equal(unverifiedPr.reusable, false)
  assert.ok(unverifiedPr.gaps.some(g => g.includes('证据')))

  const cancelled = assessDeliveryReuse({ issue: closedIssue(), record: { scope: { state: 'cancelled' } } })
  assert.equal(cancelled.reusable, false)

  const wrongBranch = assessDeliveryReuse({ issue: closedIssue(), expectedBranch: 'main' })
  assert.equal(wrongBranch.reusable, false)
})

test('AC2 新增范围另行办理（单列 newScope），不混入旧交付版本事实，旧版本部分仍可复用', t => {
  const result = assessDeliveryReuse({
    issue: closedIssue(), expectedBranch: 'dev',
    newScope: ['新增报表导出能力', '支持批量回滚接口'],
  })
  assert.equal(result.reusable, true)
  assert.deepEqual(result.newScope, ['新增报表导出能力', '支持批量回滚接口'])
  assert.equal(result.newScopeAction, 'separate', '新增范围必须标记另行办理')
  assert.ok(!JSON.stringify(result.delivered).includes('新增报表导出能力'), '旧交付版本事实不能被新范围改写')
})

test('AC3 + 门禁：复用台账只记复用关系；active/lifecycle/调用者授权门禁；拒绝调度原单与继承权限', t => {
  const env = setupService(t)
  const service = env.make()
  const input = {
    spaceId: env.space.id, agent: env.agent, consumerKey: CONSUMER_KEY,
    issue: closedIssue(), expectedBranch: 'dev', newScope: ['新增导出按钮'],
  }
  const recorded = service.verifyAndRecord(input)
  assert.equal(recorded.recorded, true)
  assert.equal(recorded.reusable, true)
  assert.equal(service.list({ spaceId: env.space.id }).length, 1)
  const entry = service.get({ consumerKey: CONSUMER_KEY, sourceKey: SOURCE_KEY })
  assert.equal(entry.sourceKey, SOURCE_KEY)
  assert.deepEqual(entry.newScope, ['新增导出按钮'])
  assert.equal(JSON.stringify(entry).includes('worktreePath'), false, '复用关系绝不携带原执行者工作树作为操作句柄')

  assert.equal(service.authorizeConsumerAction({ consumerKey: CONSUMER_KEY, sourceKey: SOURCE_KEY, action: 'read-evidence' }).allowed, true)
  assert.equal(service.authorizeConsumerAction({ consumerKey: CONSUMER_KEY, sourceKey: SOURCE_KEY, action: 'reference-version' }).allowed, true)
  for (const action of ['schedule-source', 'dispatch-source', 'reopen-source', 'modify-source', 'change-source-scope', 'inherit-source-permissions', 'use-source-session', 'use-source-worktree', 'close-source']) {
    const verdict = service.authorizeConsumerAction({ consumerKey: CONSUMER_KEY, sourceKey: SOURCE_KEY, action, sessionId: 'session-evil' })
    assert.equal(verdict.allowed, false, action + ' 必须被拒绝')
    assert.ok(verdict.reason.length > 0)
  }

  // 未授权会话：非本空间原生工作区成员
  assert.throws(() => service.verifyAndRecord({ ...input, consumerKey: REPO_KEY + '#201', agent: env.strangerAgent }), err => {
    assert.ok(err instanceof DeliveryReuseError)
    assert.ok(['SPACE_ACCESS_DENIED', 'MAIN_SESSION_REQUIRED'].includes(err.code))
    return true
  })

  // Hive 全局生命周期门禁关闭：零写入
  const closedLifecycle = env.make({ lifecycle: { canAct: () => false } })
  assert.throws(() => closedLifecycle.verifyAndRecord({ ...input, consumerKey: REPO_KEY + '#202' }), err => err.code === 'LIFECYCLE_INACTIVE')
  assert.equal(closedLifecycle.get({ consumerKey: REPO_KEY + '#202', sourceKey: SOURCE_KEY }), null)

  // 空间暂停 / 归档：零写入
  env.store.setSpaceLifecycle({ spaceId: env.space.id, state: 'paused', reason: '暂停测试' })
  assert.throws(() => service.verifyAndRecord({ ...input, consumerKey: REPO_KEY + '#203' }), err => err.code === 'SPACE_NOT_ACTIVE')
  env.store.setSpaceLifecycle({ spaceId: env.space.id, state: 'active' })

  // 证据不足时不记录复用关系、返回明确缺口
  const insufficient = service.verifyAndRecord({ ...input, consumerKey: REPO_KEY + '#204', issue: closedIssue({ stateReason: 'NOT_PLANNED' }) })
  assert.equal(insufficient.recorded, false)
  assert.equal(insufficient.reusable, false)
  assert.ok(insufficient.gaps.length > 0)
  assert.equal(service.get({ consumerKey: REPO_KEY + '#204', sourceKey: SOURCE_KEY }), null)

  // clearAll 同时清空内存与台账文件
  service.clearAll()
  assert.deepEqual(service.list({ spaceId: env.space.id }), [])
  const onDisk = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'delivery-reuse.json'), 'utf8'))
  assert.equal(Object.keys(onDisk.reuses ?? {}).length, 0)
})
