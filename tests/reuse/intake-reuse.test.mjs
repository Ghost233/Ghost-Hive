import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover } from '../../plugin/dsh-ghost-hive/lib/intake.js'

const OWNER = 'acme-org'
const REPO = 'service-alpha'
const REPO_KEY = `github.com/${OWNER}/${REPO}`

function issueRef(number) {
  return { key: `${REPO_KEY}#${number}`, repoKey: REPO_KEY, owner: OWNER, repo: REPO, number, url: `https://github.com/${OWNER}/${REPO}/issues/${number}` }
}

function issueFor(ref, overrides = {}) {
  return {
    number: ref.number, repoKey: ref.repoKey, title: `工单 ${ref.number}`, body: '', bodyExcerpt: '',
    state: 'OPEN', labels: ['ready-for-agent'], url: ref.url, updatedAt: '2026-12-20T00:00:00Z',
    ...overrides,
  }
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive204-intake-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mainPath = path.join(root, 'main')
  fs.mkdirSync(mainPath, { recursive: true })
  const space = {
    id: 'space-1', name: '复用空间', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath: mainPath, repoName: REPO,
      remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', sessionId: null },
    },
  }
  const listSpaces = () => [space]
  const workspaceRegistry = {
    get: id => id === 'ws-1' ? { id: 'ws-1', title: 'main', path: mainPath, sessionIds: ['session-main-1'] } : undefined,
    list: () => [{ id: 'ws-1', title: 'main', path: mainPath, sessionIds: ['session-main-1'] }],
  }
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const agentFor = text => ({
    session: {
      id: 'session-main-1', header: { id: 'session-main-1', cwd: mainPath },
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      ],
    },
  })
  return { root, mainPath, space, listSpaces, workspaceRegistry, intakeStore, agentFor }
}

const mergedPr = { number: 11, url: `https://github.com/${OWNER}/${REPO}/pull/11`, state: 'MERGED', merged: true, mergedAt: '2026-12-20T09:00:00Z', baseRefName: 'dev', verified: true, repoKey: REPO_KEY }

test('接管新主单引用已交付工单：一致直接复用且不建执行归属，证据不足列缺口，新增范围另行办理且不改写旧单', async t => {
  const env = setup(t)
  const mainRef = issueRef(100)
  const good = issueRef(101)
  const noEvidence = issueRef(102)
  const cancelledClose = issueRef(103)
  const openChild = issueRef(104)
  const mainBody = '## 本次新增范围\n在既有基础接口上新增报表导出（另行办理，不改写 101 的交付事实）。'
  const issues = new Map([
    [mainRef.key, issueFor(mainRef, { title: '新主单：复用基础接口并新增导出', body: mainBody, bodyExcerpt: mainBody, subIssues: [
      { ...good, title: '已交付基础接口', state: 'CLOSED', stateReason: 'COMPLETED', closedByPullRequestsReferences: [mergedPr] },
      { ...noEvidence, title: '无证据关闭单', state: 'CLOSED', stateReason: 'COMPLETED' },
      { ...cancelledClose, title: '取消关闭单', state: 'CLOSED', stateReason: 'NOT_PLANNED' },
      { ...openChild, title: '未完成开放子单', state: 'OPEN', labels: ['ready-for-agent'] },
    ], related: { explicit: [], plain: [] } })],
    [good.key, issueFor(good, { title: '已交付基础接口', body: '已按约交付。', state: 'CLOSED', stateReason: 'COMPLETED', closedByPullRequestsReferences: [mergedPr] })],
    [noEvidence.key, issueFor(noEvidence, { state: 'CLOSED', stateReason: 'COMPLETED' })],
    [cancelledClose.key, issueFor(cancelledClose, { state: 'CLOSED', stateReason: 'NOT_PLANNED' })],
    [openChild.key, issueFor(openChild, { state: 'OPEN' })],
  ])
  const readIssue = async ({ ref }) => {
    const found = issues.get(ref.key)
    if (!found) throw new Error('unexpected read ' + ref.key)
    return found
  }

  // 101 先前曾被接管过：有一条属于原归属的 intake 记录，复用绝不能改写它。
  env.intakeStore.takeOver({ space: env.space, ref: good, issue: issues.get(good.key), sessionId: 'session-old-owner', startRequested: false, claimMainSession: false })
  const sourceBefore = env.intakeStore.getTakeover(good)

  const result = await executeTakeover({
    listSpaces: env.listSpaces, workspaceRegistry: env.workspaceRegistry, intakeStore: env.intakeStore,
    readIssue, agent: env.agentFor('接管 acme-org/service-alpha#100 并开工'), reference: `${OWNER}/${REPO}#${mainRef.number}`,
  })

  const items = result.plan.items
  const item101 = items.find(item => item.key === good.key)
  assert.equal(item101.included, false, '已复用旧单绝不进入派发清单')
  assert.equal(item101.role, 'evidence')
  assert.equal(item101.reuse?.reusable, true, '交付证据与默认完成条件一致时直接复用：' + JSON.stringify(item101))
  assert.deepEqual(item101.reuse.gaps, [])

  const item102 = items.find(item => item.key === noEvidence.key)
  assert.equal(item102.included, false)
  assert.equal(item102.reuse?.reusable, false, '无交付证据的关闭项不能假定满足')
  assert.ok(item102.reuse.gaps.length > 0)
  assert.ok(item102.missing.some(text => item102.reuse.gaps.includes(text)), '证据缺口同步显示在 missing 中')

  const item103 = items.find(item => item.key === cancelledClose.key)
  assert.equal(item103.reuse?.reusable, false)
  assert.ok(item103.reuse.gaps.length > 0)

  const rootItem = items.find(item => item.role === 'root')
  assert.ok(rootItem.reuse, '新主单 root 项必须携带复用汇总')
  assert.ok(rootItem.reuse.reusedKeys.includes(good.key))
  assert.ok(rootItem.reuse.gapKeys.includes(noEvidence.key))
  assert.ok(rootItem.reuse.newScope.length > 0, '主单正文声明的新增范围必须单列另行办理')
  assert.ok(rootItem.reuse.newScope.some(text => text.includes('报表导出')))
  assert.deepEqual(result.reuse, rootItem.reuse)

  // 新纳入开工的只有 root 与在途 104；101 不新建接管记录，旧 intake 记录逐字未改
  const includedKeys = items.filter(item => item.included).map(item => item.key)
  assert.deepEqual(includedKeys, [mainRef.key, openChild.key])
  const records = env.intakeStore.listTakeovers()
  assert.equal(records.filter(r => r.number === 101).length, 1)
  assert.deepEqual(env.intakeStore.getTakeover(good), sourceBefore, '复用绝不改写原工单交付事实或归属')
  assert.equal(records.find(r => r.number === 101).mainSessionId, sourceBefore.mainSessionId)
})

test('新主单对旧交付显式声明 Hive-Requires 版本要求：满足才复用，不满足列出产物缺口且不派旧单', async t => {
  const env = setup(t)
  const mainRef = issueRef(200)
  const dep = issueRef(201)
  const baseDep = { ...issueFor(dep, { title: '产物接口工单', state: 'CLOSED', stateReason: 'COMPLETED', closedByPullRequestsReferences: [mergedPr] }), key: dep.key }
  const makeIssues = rootRequiresBody => {
    const m = issueFor(mainRef, {
      title: '新主单版本核验', body: rootRequiresBody, bodyExcerpt: rootRequiresBody,
      artifactRequirements: [{ dependencyKey: dep.key, name: 'svc-api', version: '2.0.0', export: null }],
      subIssues: [{ ...dep, title: '产物接口工单', state: 'CLOSED', stateReason: 'COMPLETED', closedByPullRequestsReferences: [mergedPr] }],
      related: { explicit: [], plain: [] },
    })
    return new Map([[mainRef.key, m], [dep.key, baseDep]])
  }
  const readWith = map => async ({ ref }) => map.get(ref.key)

  const missingArtifact = await executeTakeover({
    listSpaces: env.listSpaces, workspaceRegistry: env.workspaceRegistry, intakeStore: env.intakeStore,
    readIssue: readWith(makeIssues(`Hive-Requires: ${OWNER}/${REPO}#201 svc-api@2.0.0`)),
    agent: env.agentFor('接管 acme-org/service-alpha#200'), reference: `${OWNER}/${REPO}#${mainRef.number}`,
  })
  const missItem = missingArtifact.plan.items.find(i => i.key === dep.key)
  assert.equal(missItem.included, false)
  assert.equal(missItem.reuse?.reusable, false)
  assert.ok(missItem.reuse.gaps.some(g => g.includes('svc-api')), '缺口需指出缺失产物：' + JSON.stringify(missItem.reuse))
  assert.equal(env.intakeStore.getTakeover(dep), undefined)
})
