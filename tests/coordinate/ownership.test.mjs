import test from 'node:test'
import assert from 'node:assert/strict'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { analyzeIteration } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'

const COORD = 'acme-org/hive-coord'
const SERVICE = 'acme-org/service-alpha'

function repo(workspaceId, path, fullName, ownerId) {
  const [owner, name] = fullName.split('/')
  return {
    workspaceId, workspacePath: path, repoName: name, displayName: name,
    remote: { name: 'origin', url: `https://github.com/${fullName}.git`, host: 'github.com', owner, repo: name },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: ownerId, role: 'repo-owner', displayName: `${name} 仓库负责人`, sessionId: null },
  }
}

function space() {
  return {
    id: 'space-1', name: '迭代协调空间', multiRepoMode: true,
    coordinationRepo: repo('ws-coord', '/repo/coord', COORD, 'owner-coord'),
    businessRepos: [repo('ws-service', '/repo/service', SERVICE, 'owner-service')],
  }
}

function entry(reference, boundSpace = space()) {
  const ref = parseIssueReference(reference)
  const all = [boundSpace.coordinationRepo, ...(boundSpace.businessRepos ?? [])].filter(Boolean)
  const target = all.find(item => item.remote && `github.com/${item.remote.owner}/${item.remote.repo}` === ref.repoKey) ?? null
  return {
    ref, repo: target,
    issue: {
      number: ref.number, title: '夹具工单', bodyExcerpt: '', bodyTruncated: false, state: 'OPEN',
      labels: [], url: ref.url, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false,
      subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false,
    },
  }
}

function analyze(entries, intakes) {
  return analyzeIteration({
    space: space(),
    entries,
    userReferenceKeys: entries.map(item => item.ref.key),
    intakes,
    currentSessionId: 'session-main',
    startRequested: true,
    now: () => '2026-12-22T00:00:00.000Z',
  })
}

test('coordinate plan shows the persisted owner and blocks when a legacy losing plan still claims the ticket', () => {
  const childKey = 'github.com/' + SERVICE + '#201'
  const rootAKey = 'github.com/' + COORD + '#101'
  const rootBKey = 'github.com/' + COORD + '#110'
  const child = {
    spaceId: 'space-1', repoKey: 'github.com/' + SERVICE, number: 201, parentKey: rootAKey,
    mainSessionId: 'session-main', issueState: 'OPEN',
    startIntent: { requested: true, sessionId: 'session-main' },
  }
  const rootA = {
    spaceId: 'space-1', repoKey: 'github.com/' + COORD, number: 101, mainSessionId: 'session-main', issueState: 'OPEN',
    startIntent: { requested: true, sessionId: 'session-main' },
    plan: { version: 1, items: [{ key: childKey, included: true }], scope: { mode: 'all', selected: [], excluded: [] } },
  }
  const rootB = {
    spaceId: 'space-1', repoKey: 'github.com/' + COORD, number: 110, mainSessionId: 'session-main', issueState: 'OPEN',
    startIntent: { requested: true, sessionId: 'session-main' },
    plan: { version: 1, items: [{ key: childKey, included: true }], scope: { mode: 'all', selected: [], excluded: [] } },
  }
  const entries = [entry(SERVICE + '#201')]
  for (const intakes of [[child, rootA, rootB], [rootB, rootA, child], [rootA, rootB, child]]) {
    const plan = analyze(entries, intakes)
    const item = plan.items.find(value => value.key === childKey)
    assert.equal(item.ownership.ownerKey, rootAKey)
    assert.equal(item.ownership.kind, 'iteration-child')
    assert.equal(plan.ownershipConflicts.length, 1)
    assert.equal(plan.ownershipConflicts[0].kind, 'shared-plan')
    assert.equal(plan.ownershipConflicts[0].declaredOwnerKey, rootAKey)
    assert.deepEqual(plan.ownershipConflicts[0].conflictingPlanKeys, [rootBKey])
    assert.ok(plan.dispatch.blockedBy.includes('ownership-conflict:' + childKey))
    assert.equal(plan.dispatch.state, 'blocked-ownership-conflict')
    assert.equal(plan.dispatch.started, false)
    assert.equal(plan.dispatch.dispatched, false)
  }

  // Only the owning plan includes it: no conflict and the existing recorded start still authorizes only the owner.
  const singleOwner = analyze(entries, [{ ...rootB, plan: { version: 1, items: [{ key: childKey, included: false, cancelled: true }], scope: { mode: 'all', selected: [], excluded: [] } } }, child, rootA])
  assert.deepEqual(singleOwner.ownershipConflicts, [])
  assert.equal(singleOwner.dispatch.started, true)
  assert.equal(singleOwner.dispatch.state, 'ready-for-dispatch')

  // Standalone ticket has no shared-plan conflict.
  const standalone = { spaceId: 'space-1', repoKey: 'github.com/' + SERVICE, number: 201, mainSessionId: 'session-main', issueState: 'OPEN', startIntent: { requested: true, sessionId: 'session-main' } }
  const own = analyze(entries, [standalone])
  assert.equal(own.items[0].ownership.kind, 'standalone')
  assert.equal(own.items[0].ownership.ownerKey, childKey)
  assert.equal(own.dispatch.started, true)
  assert.deepEqual(own.ownershipConflicts, [])
})
