import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeOwnerSplit, executeProgressQuery } from '../../plugin/dsh-ghost-hive/lib/intake.js'

const NOW = new Date('2026-12-25T12:00:00Z')
const BEFORE = '2026-12-20T10:00:00Z'
const COORD_REPO = 'github.com/coord-org/coord'
const ALPHA_REPO = 'github.com/acme-org/alpha'
const BETA_REPO = 'github.com/acme-org/beta'
const coord = parseIssueReference('coord-org/coord#100')
const alphaSummary = parseIssueReference('acme-org/alpha#200')
const alphaLeaf = parseIssueReference('acme-org/alpha#210')
const betaSummary = parseIssueReference('acme-org/beta#300')
const betaLeaf = parseIssueReference('acme-org/beta#310')

function repoOf({ workspaceId, workspacePath, repoName, ownerId, ownerSessionId, githubLogin }) {
  return {
    workspaceId, workspacePath, repoName, displayName: repoName,
    remote: { name: 'origin', url: `https://github.com/${repoName === 'coord' ? 'coord-org' : 'acme-org'}/${repoName}.git`, host: 'github.com', owner: repoName === 'coord' ? 'coord-org' : 'acme-org', repo: repoName },
    account: { status: 'verified', login: githubLogin, host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: ownerId, role: 'repo-owner', displayName: repoName + ' owner', sessionId: ownerSessionId },
  }
}

function agentOf(sessionId, cwd, text) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return {
    session: { id: sessionId, header: { id: sessionId, cwd }, readEvents: async () => events },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) },
  }
}

function issueOf(ref, overrides = {}) {
  return {
    key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
    title: '工单 ' + ref.number, body: '夹具正文', bodyExcerpt: '夹具正文', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: `https://${ref.repoKey}/issues/${ref.number}`,
    author: 'fixture', createdAt: '2026-12-18T09:00:00Z', updatedAt: '2026-12-21T10:00:00Z',
    parent: null, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, related: { explicit: [], plain: [] },
    ...overrides,
  }
}
function linked(ref) { return { key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number, url: ref.url, title: '工单 ' + ref.number, state: 'OPEN', createdAt: '2026-12-18T09:00:00Z' } }

test('multi-repo keeps one split grant per (repoKey, grantedForKey), reuses each grant in later turns, and traces every business summary subtree independently', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-multi-owner-split-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const coordRepo = repoOf({ workspaceId: 'ws-coord', workspacePath: '/repo/coord', repoName: 'coord', ownerId: 'owner-coord', ownerSessionId: 'session-main-1', githubLogin: 'coord-account' })
  const alphaRepo = repoOf({ workspaceId: 'ws-alpha', workspacePath: '/repo/alpha', repoName: 'alpha', ownerId: 'owner-alpha', ownerSessionId: 'session-owner-alpha', githubLogin: 'alpha-account' })
  const betaRepo = repoOf({ workspaceId: 'ws-beta', workspacePath: '/repo/beta', repoName: 'beta', ownerId: 'owner-beta', ownerSessionId: 'session-owner-beta', githubLogin: 'beta-account' })
  const space = { id: 'space-multi', name: 'Multi', multiRepoMode: true, coordinationRepo: coordRepo, businessRepos: [alphaRepo, betaRepo] }
  const workspaces = [
    { id: 'ws-coord', path: '/repo/coord', title: 'coord', sessionIds: ['session-main-1'] },
    { id: 'ws-alpha', path: '/repo/alpha', title: 'alpha', sessionIds: ['session-owner-alpha'] },
    { id: 'ws-beta', path: '/repo/beta', title: 'beta', sessionIds: ['session-owner-beta'] },
  ]
  const workspaceRegistry = { get: id => workspaces.find(ws => ws.id === id), list: () => workspaces }
  const listSpaces = () => [space]
  const issues = new Map()
  const frontMatter = { subIssuesTotal: 1, subIssuesTruncated: false, relationHistoryComplete: true, relationEvents: [{ type: 'added', createdAt: BEFORE, subIssue: { number: 210 } }] }
  issues.set(coord.key, issueOf(coord, { title: '多仓汇总', body: '交付 Alpha 与 Beta 汇总；跨仓契约不变。', subIssues: [linked(alphaSummary), linked(betaSummary)], subIssuesTotal: 2, subIssuesTruncated: false, relationHistoryComplete: true, relationEvents: [] }))
  issues.set(alphaSummary.key, issueOf(alphaSummary, { title: 'Alpha 业务汇总', body: '交付本仓原定工作；不改变原验收与跨仓契约。', subIssues: [linked(alphaLeaf)], ...frontMatter }))
  issues.set(alphaLeaf.key, issueOf(alphaLeaf, { title: 'Alpha 原范围子单' }))
  issues.set(betaSummary.key, issueOf(betaSummary, { title: 'Beta 业务汇总', body: '交付本仓原定工作；不改变原验收与跨仓契约。', subIssues: [linked(betaLeaf)], ...frontMatter, relationEvents: [{ type: 'added', createdAt: BEFORE, subIssue: { number: 310 } }] }))
  issues.set(betaLeaf.key, issueOf(betaLeaf, { title: 'Beta 原范围子单' }))
  const readIssue = async ({ ref }) => { const issue = issues.get(ref.key); if (!issue) throw new Error('unexpected read ' + ref.key); return issue }

  await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore: store, readIssue,
    agent: agentOf('session-main-1', '/repo/coord', '接管 coord-org/coord#100 并开工'),
    reference: 'coord-org/coord#100', now: NOW,
  })
  const initial = store.getTakeover(coord)
  assert.equal(initial.plan.items.find(item => item.key === alphaSummary.key).summary, true)
  assert.equal(initial.plan.items.find(item => item.key === betaSummary.key).summary, true)

  const writes = []
  let alphaNext = 501
  let betaNext = 601
  const createSubIssue = async ({ parentRef, title, body }) => {
    const alpha = parentRef.repoKey === ALPHA_REPO
    const number = alpha ? alphaNext++ : betaNext++
    const ref = parseIssueReference(`${alpha ? 'acme-org/alpha' : 'acme-org/beta'}#${number}`)
    writes.push({ parentKey: parentRef.key, title, body })
    issues.set(ref.key, issueOf(ref, { title, body, bodyExcerpt: body, createdAt: '2026-12-25T12:10:00Z', updatedAt: '2026-12-25T12:10:00Z' }))
    return { ref, url: ref.url }
  }
  const executions = new Map()
  const executionStore = { getByIssue: (repoKey, number) => executions.get(`${repoKey}#${number}`) ?? null }
  const split = ({ sessionId, cwd, text, reference, children, now }) => executeOwnerSplit({
    listSpaces, workspaceRegistry, intakeStore: store, executionStore, readIssue, createSubIssue,
    agent: agentOf(sessionId, cwd, text), reference, children, now: new Date(now),
  })

  const alphaFirst = await split({ sessionId: 'session-owner-alpha', cwd: '/repo/alpha', text: '把 acme-org/alpha#200 拆分为正式子单', reference: 'acme-org/alpha#200', children: [{ title: 'Alpha 拆分 A', body: '在原范围内实现 A；不改变原验收。' }], now: '2026-12-25T12:20:00Z' })
  assert.equal(alphaFirst.added.length, 1)
  assert.equal(alphaFirst.grant.repoKey, ALPHA_REPO)
  assert.equal(alphaFirst.grant.grantedForKey, alphaSummary.key)
  assert.deepEqual(alphaFirst.ownerSplitTrace.map(entry => entry.key), [`${ALPHA_REPO}#501`], 'alpha 拆单回显只包含本仓拆分子单')
  assert.equal(alphaFirst.ownerSplitTrace.some(entry => entry.key.startsWith(BETA_REPO)), false)
  const afterAlpha = store.getTakeover(coord)
  assert.equal(afterAlpha.plan.ownerSplitAuthorization.id, alphaFirst.grant.id)
  assert.equal(afterAlpha.plan.ownerSplitAuthorizations.length, 1)
  assert.equal(afterAlpha.plan.ownerSplitAuthorizations[0].repoKey, ALPHA_REPO)

  const betaFirst = await split({ sessionId: 'session-owner-beta', cwd: '/repo/beta', text: '把 acme-org/beta#300 拆分为正式子单', reference: 'acme-org/beta#300', children: [{ title: 'Beta 拆分 A', body: '在原范围内实现 B；不改变原验收。' }], now: '2026-12-25T12:30:00Z' })
  assert.equal(betaFirst.added.length, 1)
  assert.equal(betaFirst.grant.repoKey, BETA_REPO)
  assert.equal(betaFirst.grant.grantedForKey, betaSummary.key)
  assert.deepEqual(betaFirst.ownerSplitTrace.map(entry => entry.key), [`${BETA_REPO}#601`], 'beta 拆单回显不带出 alpha 子单')
  assert.equal(betaFirst.ownerSplitTrace.some(entry => entry.key.startsWith(ALPHA_REPO)), false)
  const afterBeta = store.getTakeover(coord)
  assert.equal(afterBeta.plan.ownerSplitAuthorization.id, alphaFirst.grant.id, 'legacy single slot stays readable')
  assert.equal(afterBeta.plan.ownerSplitAuthorization.id, alphaFirst.grant.id)
  assert.deepEqual(afterBeta.plan.ownerSplitAuthorizations.map(g => `${g.repoKey}|${g.grantedForKey}`).sort(), [`${ALPHA_REPO}|${alphaSummary.key}`, `${BETA_REPO}|${betaSummary.key}`].sort())
  assert.equal(afterBeta.plan.ownerSplitAuthorizations.find(g => g.repoKey === ALPHA_REPO).id, alphaFirst.grant.id)
  assert.equal(afterBeta.plan.ownerSplitAuthorizations.find(g => g.repoKey === BETA_REPO).id, betaFirst.grant.id)
  assert.equal(afterBeta.ownerSplitAuthorizations.length, 2)

  // Next turn: neither repo repeats the user grant. Both persisted grants are reused independently.
  const betaSecond = await split({ sessionId: 'session-owner-beta', cwd: '/repo/beta', text: '请按已授权拆分。', reference: 'acme-org/beta#300', children: [{ title: 'Beta 拆分 B', body: '在原范围内实现 B2；不改变原验收。' }], now: '2026-12-25T12:40:00Z' })
  assert.equal(betaSecond.grant.id, betaFirst.grant.id)
  assert.equal(betaSecond.added.length, 1)
  const alphaSecond = await split({ sessionId: 'session-owner-alpha', cwd: '/repo/alpha', text: '请按已授权拆分。', reference: 'acme-org/alpha#200', children: [{ title: 'Alpha 拆分 B', body: '在原范围内实现 A2；不改变原验收。' }], now: '2026-12-25T12:50:00Z' })
  assert.equal(alphaSecond.grant.id, alphaFirst.grant.id)
  assert.equal(alphaSecond.added.length, 1)
  assert.deepEqual(alphaSecond.ownerSplitTrace.map(entry => entry.key).sort(), [`${ALPHA_REPO}#501`, `${ALPHA_REPO}#502`].sort())
  assert.equal(alphaSecond.ownerSplitTrace.some(entry => entry.key.startsWith(BETA_REPO)), false)
  assert.deepEqual(betaSecond.ownerSplitTrace.map(entry => entry.key).sort(), [`${BETA_REPO}#601`, `${BETA_REPO}#602`].sort(), 'beta 拆单回显仍不带出 alpha 子单')
  assert.equal(betaSecond.ownerSplitTrace.some(entry => entry.key.startsWith(ALPHA_REPO)), false)
  assert.equal(writes.length, 4)
  const root = store.getTakeover(coord)
  assert.equal(root.plan.ownerSplitAuthorizations.length, 2)
  assert.equal(root.plan.ownerSplits.length, 4)
  assert.equal(root.plan.ownerSplits.filter(entry => entry.parentKey === alphaSummary.key).every(entry => entry.authorization.grantedBy.grantId === alphaFirst.grant.id && entry.grantId === alphaFirst.grant.id), true)
  assert.equal(root.plan.ownerSplits.filter(entry => entry.parentKey === betaSummary.key).every(entry => entry.authorization.grantedBy.grantId === betaFirst.grant.id && entry.grantId === betaFirst.grant.id), true)
  for (const key of [`${ALPHA_REPO}#501`, `${ALPHA_REPO}#502`, `${BETA_REPO}#601`, `${BETA_REPO}#602`]) {
    const item = root.plan.items.find(entry => entry.key === key)
    assert.equal(item.ownerSplit, true)
    assert.equal(item.inheritedStart, true)
    assert.equal(item.authorization.source, 'owner-authorized-split')
  }
  assert.equal(store.getTakeover(alphaSummary).plan, undefined, 'summary child records stay plan-less')
  assert.equal(store.getTakeover(betaSummary).plan, undefined)

  executions.set(`${ALPHA_REPO}#501`, { status: 'settled', sessionId: 'exec-a1', deliveries: [{ id: 'delivery-a1', status: 'accepted' }] })
  executions.set(`${BETA_REPO}#601`, { status: 'running', sessionId: 'exec-b1', deliveries: [{ id: 'delivery-b1', status: 'delivered' }] })
  const query = reference => executeProgressQuery({
    listSpaces, workspaceRegistry, intakeStore: store, executionStore, readIssue,
    agent: agentOf('session-main-1', '/repo/coord', '查看 ' + reference + ' 进度'),
    reference,
  })
  const alphaView = await query('acme-org/alpha#200')
  assert.equal(alphaView.found, true)
  assert.deepEqual(alphaView.ownerSplitTrace.map(entry => entry.key).sort(), [`${ALPHA_REPO}#501`, `${ALPHA_REPO}#502`].sort())
  assert.equal(alphaView.ownerSplitTrace.find(entry => entry.key === `${ALPHA_REPO}#501`).result.state, 'settled')
  assert.equal(alphaView.ownerSplitTrace.find(entry => entry.key === `${ALPHA_REPO}#501`).result.latestDeliveryStatus, 'accepted')
  assert.equal(alphaView.ownerSplitTrace.find(entry => entry.key === `${ALPHA_REPO}#501`).childStartRequested, true)
  assert.equal(alphaView.ownerSplitTrace.find(entry => entry.key === `${ALPHA_REPO}#502`).result.state, 'awaiting-dispatch')
  assert.equal(alphaView.ownerSplitTrace.some(entry => entry.key.startsWith(BETA_REPO)), false)

  const betaView = await query('acme-org/beta#300')
  assert.deepEqual(betaView.ownerSplitTrace.map(entry => entry.key).sort(), [`${BETA_REPO}#601`, `${BETA_REPO}#602`].sort())
  assert.equal(betaView.ownerSplitTrace.find(entry => entry.key === `${BETA_REPO}#601`).result.state, 'running')
  assert.equal(betaView.ownerSplitTrace.find(entry => entry.key === `${BETA_REPO}#601`).result.latestDeliveryStatus, 'delivered')
  assert.equal(betaView.ownerSplitTrace.find(entry => entry.key === `${BETA_REPO}#602`).result.state, 'awaiting-dispatch')
  assert.equal(betaView.ownerSplitTrace.some(entry => entry.key.startsWith(ALPHA_REPO)), false)

  const rootView = await query('coord-org/coord#100')
  assert.deepEqual(rootView.ownerSplitTrace.map(entry => entry.key).sort(), [`${ALPHA_REPO}#501`, `${ALPHA_REPO}#502`, `${BETA_REPO}#601`, `${BETA_REPO}#602`].sort())
  const rootTrace501 = rootView.ownerSplitTrace.find(entry => entry.key === `${ALPHA_REPO}#501`)
  assert.equal(rootTrace501.result.state, 'settled')
  assert.equal(rootTrace501.result.latestDeliveryStatus, 'accepted')
  assert.equal(rootView.ownerSplitTrace.find(entry => entry.key === `${BETA_REPO}#601`).result.latestDeliveryStatus, 'delivered')
})
