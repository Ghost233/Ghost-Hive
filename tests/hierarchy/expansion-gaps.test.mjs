import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, incompleteExpansionNotice } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { assertCompletePlan } from '../../plugin/dsh-ghost-hive/lib/main-settle.js'

function tempStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-expansion-gap-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return openIntakeStore(path.join(root, 'intakes.json'))
}

function spaceOf() {
  const repo = {
    workspaceId: 'ws-alpha', workspacePath: '/repo/service-alpha', repoName: 'service-alpha', displayName: 'service-alpha',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-alpha', role: 'repo-owner', displayName: 'alpha owner', sessionId: null },
  }
  return { id: 'space-1', name: 'Alpha', multiRepoMode: false, repo }
}

function registryOf(space) {
  const entry = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: ['session-main-1'] }
  return { get: id => id === 'ws-alpha' ? entry : undefined, list: () => [entry] }
}

function fakeAgent(text) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return {
    session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: '/repo/service-alpha' }, readEvents: async () => events },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) },
  }
}

function issueFor(ref, overrides = {}) {
  return {
    number: ref.number, title: '工单 ' + ref.number, bodyExcerpt: 'fixture', bodyTruncated: false,
    state: 'OPEN', labels: ['ready-for-agent'], url: `https://${ref.repoKey}/issues/${ref.number}`,
    author: 'fixture', updatedAt: '2026-12-21T10:00:00Z', ...overrides,
  }
}

function refOf(number, repo = 'service-alpha', owner = 'acme-org') {
  return parseIssueReference(`${owner}/${repo}#${number}`)
}

async function takeover(t, { root, issues, readIssue }) {
  const space = spaceOf()
  const intakeStore = tempStore(t)
  const reader = readIssue ?? (async ({ ref }) => {
    const issue = issues.get(ref.key)
    if (!issue) throw new Error('unexpected read ' + ref.key)
    return issue
  })
  const result = await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registryOf(space), intakeStore, readIssue: reader,
    agent: fakeAgent(`接管 ${root.owner}/${root.repo}#${root.number} 并开工`), reference: `${root.owner}/${root.repo}#${root.number}`,
  })
  return { result, intakeStore, record: intakeStore.getTakeover(root) }
}

test('twelve-level relationship expands fully; depth is never execution eligibility', async t => {
  const refs = Array.from({ length: 12 }, (_, index) => refOf(100 + index))
  const issues = new Map()
  for (let index = 0; index < refs.length; index++) {
    const ref = refs[index]
    const next = refs[index + 1]
    issues.set(ref.key, issueFor(ref, next ? { subIssues: [{ ...next, title: '下级 ' + next.number, state: 'OPEN' }] } : {}))
  }
  const { result, intakeStore, record } = await takeover(t, { root: refs[0], issues })
  const items = new Map(result.plan.items.map(item => [item.key, item]))
  assert.equal(result.plan.items.length, 12)
  assert.equal(result.plan.truncated, false)
  for (let index = 0; index < refs.length - 1; index++) {
    const item = items.get(refs[index].key)
    assert.equal(item.role, index === 0 ? 'root' : 'summary')
    assert.equal(item.summary, true)
    assert.equal(item.executableScope, 'summary')
    assert.equal(item.queue.ready, false)
    assert.equal(item.parentKey, index === 0 ? null : refs[index - 1].key)
  }
  const leaf = items.get(refs[11].key)
  assert.equal(leaf.role, 'child')
  assert.equal(leaf.summary, false)
  assert.equal(leaf.executableScope, 'ready')
  assert.equal(leaf.queue.ready, true)
  assert.equal(leaf.parentKey, refs[10].key)
  assert.deepEqual(collectReadyQueue(intakeStore.listTakeovers()).map(entry => entry.key), [refs[11].key])
  assert.doesNotThrow(() => assertCompletePlan(record))
  assert.equal(incompleteExpansionNotice(result.plan), null)
})

test('a truncated subordinate listing is shown as pending expansion and blocks completion', async t => {
  const root = refOf(100)
  const child = refOf(101)
  const hidden = refOf(102)
  const issues = new Map([
    [root.key, issueFor(root, { subIssues: [{ ...child, title: 'child', state: 'OPEN' }], subIssuesTotal: 5, subIssuesTruncated: true })],
    [child.key, issueFor(child, { title: 'child' })],
  ])
  const { result, intakeStore, record } = await takeover(t, { root, issues })
  const items = new Map(result.plan.items.map(item => [item.key, item]))
  const rootItem = items.get(root.key)
  assert.equal(rootItem.summary, true)
  assert.equal(rootItem.executableScope, 'summary')
  assert.equal(rootItem.queue.ready, false)
  assert.equal(items.get(child.key).executableScope, 'ready')
  const gap = items.get('truncated:' + root.key + ':subIssues')
  assert.ok(gap, 'truncated listing must be visible as a gap')
  assert.equal(gap.role, 'gap')
  assert.equal(gap.included, false)
  assert.equal(gap.parentKey, root.key)
  assert.equal(gap.gapKind, 'pending')
  assert.match(gap.reason, /暂时未取完/)
  assert.match(gap.missing.join('；'), /暂时未取完/)
  assert.match(gap.missing.join('；'), /原生子单列表不完整/)
  assert.equal(items.has(hidden.key), false)
  assert.equal(result.plan.truncated, true)
  assert.match(incompleteExpansionNotice(result.plan), /展开不完整.*待续取.*上方缺口说明.*不据此宣布整体完成/)
  assert.deepEqual(collectReadyQueue(intakeStore.listTakeovers()).map(entry => entry.key), [child.key])
  assert.throws(() => assertCompletePlan(record), error => error.code === 'PLAN_INCOMPLETE')
})

test('temporary read failures are pending while auth and unbound branches are truly unreadable', async t => {
  const root = refOf(100)
  const transient = refOf(101)
  const unreadable = refOf(102)
  const throttled = refOf(103)
  const unbound = refOf(201, 'service-beta', 'other-owner')
  const issues = new Map([
    [root.key, issueFor(root, { subIssues: [transient, unreadable, throttled, unbound].map(ref => ({ ...ref, title: '子单 ' + ref.number, state: 'OPEN' })) })],
  ])
  const readIssue = async ({ ref }) => {
    if (ref.key === root.key) return issues.get(root.key)
    if (ref.key === transient.key) throw Object.assign(new Error('connection reset by peer'), { githubState: 'unavailable' })
    if (ref.key === throttled.key) throw Object.assign(new Error('API rate limit exceeded'), { githubState: 'unknown', transientFailure: true })
    if (ref.key === unreadable.key) throw Object.assign(new Error('HTTP 403: Resource not accessible'), { code: 'ISSUE_READ_FAILED', githubState: 'auth' })
    throw new Error('unexpected read ' + ref.key)
  }
  const { result, intakeStore, record } = await takeover(t, { root, issues, readIssue })
  const items = new Map(result.plan.items.map(item => [item.key, item]))
  const rootItem = items.get(root.key)
  assert.equal(rootItem.summary, true)
  assert.equal(rootItem.queue.ready, false)
  const tGap = items.get(transient.key)
  assert.equal(tGap.role, 'gap')
  assert.equal(tGap.included, false)
  assert.equal(tGap.gapKind, 'pending')
  assert.match(tGap.reason, /暂时未取完/)
  assert.match(tGap.missing.join('；'), /connection reset by peer/)
  const qGap = items.get(throttled.key)
  assert.equal(qGap.gapKind, 'pending')
  assert.match(qGap.missing.join('；'), /API rate limit exceeded/)
  const uGap = items.get(unreadable.key)
  assert.equal(uGap.role, 'gap')
  assert.equal(uGap.included, false)
  assert.equal(uGap.gapKind, 'unreadable')
  assert.match(uGap.reason, /确实不可读/)
  assert.match(uGap.missing.join('；'), /HTTP 403: Resource not accessible/)
  const boundGap = items.get(unbound.key)
  assert.equal(boundGap.gapKind, 'unreadable')
  assert.match(boundGap.missing.join('；'), /仓库未绑定/)
  assert.equal(result.plan.truncated, true)
  const notice = incompleteExpansionNotice(result.plan)
  assert.match(notice, /展开不完整.*未展开、待续取或不可读.*上方缺口说明/)
  assert.match(notice, /不据此宣布整体完成/)
  assert.equal(/数量上限|超过展开上限/.test(notice), false)
  assert.equal(result.plan.items.some(item => item.role === 'gap' && /暂时未取完/.test(item.reason)), true)
  assert.equal(result.plan.items.some(item => item.role === 'gap' && /确实不可读/.test(item.reason)), true)
  assert.deepEqual(collectReadyQueue(intakeStore.listTakeovers()).map(entry => entry.key), [])
  assert.throws(() => assertCompletePlan(record), error => error.code === 'PLAN_INCOMPLETE')
})

test('large coordinate expansion continues in batches without a hard item cap', async t => {
  const root = refOf(100)
  const leaves = Array.from({ length: 52 }, (_, index) => refOf(201 + index))
  const issues = new Map([[root.key, issueFor(root, { subIssues: leaves.map(ref => ({ ...ref, title: '子单 ' + ref.number, state: 'OPEN' })) })]])
  for (const ref of leaves) issues.set(ref.key, issueFor(ref, { title: '子单 ' + ref.number }))
  const { result, intakeStore, record } = await takeover(t, { root, issues })
  const includedLeaves = result.plan.items.filter(item => item.role === 'child' && item.included)
  assert.equal(includedLeaves.length, 52)
  assert.equal(includedLeaves.every(item => item.executableScope === 'ready'), true)
  assert.equal(result.plan.items.some(item => item.role === 'gap'), false)
  assert.equal(result.plan.items.find(item => item.key === root.key).queue.ready, false)
  assert.equal(collectReadyQueue(intakeStore.listTakeovers()).length, 52)
  assert.equal(collectReadyQueue(intakeStore.listTakeovers()).some(entry => entry.key === root.key), false)
  assert.equal(result.plan.truncated, false)
  assert.equal(incompleteExpansionNotice(result.plan), null)
  assert.doesNotThrow(() => assertCompletePlan(record))
})
