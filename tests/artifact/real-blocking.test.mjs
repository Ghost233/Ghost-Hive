import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { evaluateArtifactSet, dependencyBlockersOf, parseDependencyConditions, dependencyContentDigest } from '../../plugin/dsh-ghost-hive/lib/artifact-dependency.js'
import { readGitHubIssue, parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { executeTakeover, executeProgressQuery } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'

const REPO = 'github.com/acme-org/service-alpha'
const BASE = 'https://github.com/acme-org/service-alpha'
const NOW = new Date('2026-12-21T00:00:00Z')
const CONTENT = 'c'.repeat(64)

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-real-blocking-'))
}

function upstream(number, overrides = {}) {
  return {
    key: REPO + '#' + number,
    repoKey: REPO,
    owner: 'acme-org', repo: 'service-alpha', number,
    title: '前置 #' + number,
    state: 'OPEN',
    stateReason: null,
    closedByPullRequestsReferences: [],
    url: BASE + '/issues/' + number,
    contentDigest: CONTENT,
    artifactDeclarations: [],
    artifactRequirements: [],
    ...overrides,
  }
}

function evaluate({ root, issue, requirements = [], conditions = [], now = NOW }) {
  return evaluateArtifactSet({ dependencies: [{ issue, repoPath: root }], requirements, conditions, now })
}

function writeManifest(root, relative, manifest) {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
  const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  return { file, digest }
}

function declarationFor(name, relative, digest, extra = {}) {
  return {
    name, path: relative, digest,
    evidence: BASE + '/actions/runs/1', expires: null, error: null,
    ...extra,
  }
}

function assertWaiting(result, text, status = 'waiting') {
  assert.equal(result.details[0].status, status, JSON.stringify(result, null, 2))
  const blockers = dependencyBlockersOf(result)
  assert.ok(blockers.length > 0, 'expected a blocker')
  if (text) assert.ok(blockers.some(line => line.includes(text)), blockers.join(' | '))
}

test('native blockedBy without Hive markers waits for real completion; cancelled or unknown closure never releases', () => {
  const root = tempDir()
  try {
    assertWaiting(evaluate({ root, issue: upstream(90, { state: 'OPEN' }) }), '未完成')
    const cancelled = evaluate({ root, issue: upstream(90, { state: 'CLOSED', stateReason: 'NOT_PLANNED' }) })
    assertWaiting(cancelled, '取消')
    const duplicate = evaluate({ root, issue: upstream(90, { state: 'CLOSED', stateReason: 'DUPLICATE' }) })
    assertWaiting(duplicate, '取消')
    const unknown = evaluate({ root, issue: upstream(90, { state: 'CLOSED', stateReason: null }) })
    assertWaiting(unknown, '关闭原因不明', 'unknown')
    assert.equal(unknown.details[0].status, 'unknown')
    const completed = evaluate({ root, issue: upstream(90, { state: 'CLOSED', stateReason: 'COMPLETED' }) })
    assert.equal(completed.details[0].status, 'ready')
    assert.deepEqual(dependencyBlockersOf(completed), [])
    assert.equal(completed.details[0].conditions[0].kind, 'completion')
    assert.equal(typeof completed.details[0].conditions[0].basis, 'string')
    const reopened = evaluate({ root, issue: upstream(90, { state: 'CLOSED', stateReason: 'REOPENED' }) })
    assertWaiting(reopened, '关闭原因不明', 'unknown')
    const mergedButOpen = evaluate({
      root,
      issue: upstream(90, { state: 'OPEN', closedByPullRequestsReferences: [{ number: 501, state: 'MERGED', merged: true, mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main' }] }),
      conditions: [{ dependencyKey: REPO + '#90', kind: 'completion', basis: '等待完成' }],
    })
    assertWaiting(mergedButOpen, '未完成')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('interface readiness, real merge and specified version require their own evidence and never substitute', () => {
  const root = tempDir()
  try {
    // Merge condition: a consumable artifact is not a merged PR.
    const merge = [{ dependencyKey: REPO + '#91', kind: 'merge', branch: 'main', basis: '合入 main' }]
    const artifactReady = upstream(91, {
      state: 'CLOSED', stateReason: 'COMPLETED',
      artifactDeclarations: [declarationFor('api', 'contracts/api.json', 'a'.repeat(64))],
    })
    assertWaiting(evaluate({ root, issue: artifactReady, conditions: merge }), '合入')
    const openPr = upstream(91, { closedByPullRequestsReferences: [{ number: 501, state: 'OPEN', merged: false, mergedAt: null, baseRefName: 'main', verified: true }] })
    assertWaiting(evaluate({ root, issue: openPr, conditions: merge }), '合入')
    const otherBranch = upstream(91, { closedByPullRequestsReferences: [{ number: 502, state: 'MERGED', merged: true, mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'release/2', verified: true }] })
    assertWaiting(evaluate({ root, issue: otherBranch, conditions: merge }), 'main')
    const merged = upstream(91, { closedByPullRequestsReferences: [{ number: 503, state: 'MERGED', merged: true, mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main', verified: true }] })
    const mergedResult = evaluate({ root, issue: merged, conditions: merge })
    assert.equal(mergedResult.details[0].status, 'ready')
    assert.deepEqual(dependencyBlockersOf(mergedResult), [])

    // Interface and version conditions: use the real artifact contract, but each check is distinct.
    const interfaceCondition = [{ dependencyKey: REPO + '#92', kind: 'interface', interfaceName: 'planReadiness', basis: '接口 planReadiness 就绪' }]
    const versionCondition = [{ dependencyKey: REPO + '#93', kind: 'version', version: '1.2.0', operator: 'exact', basis: '指定版本 1.2.0' }]
    const slowVersion = writeManifest(root, 'contracts/slow.json', { name: 'api', version: '1.1.0', exports: ['planReadiness'], sourceContentDigest: CONTENT })
    const noExport = writeManifest(root, 'contracts/no-export.json', { name: 'api', version: '1.9.0', exports: [], sourceContentDigest: CONTENT })
    const good = writeManifest(root, 'contracts/good.json', { name: 'api', version: '1.2.0', exports: ['planReadiness'], sourceContentDigest: CONTENT })
    const withoutMarker = upstream(92, { state: 'CLOSED', stateReason: 'COMPLETED', closedByPullRequestsReferences: [{ number: 504, state: 'MERGED', merged: true, mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main' }] })
    assertWaiting(evaluate({ root, issue: withoutMarker, conditions: interfaceCondition }), '未声明产物')
    assertWaiting(evaluate({ root, issue: upstream(93, { state: 'CLOSED', stateReason: 'COMPLETED', closedByPullRequestsReferences: [{ number: 505, state: 'MERGED', merged: true, mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main' }] }), conditions: versionCondition }), '未声明产物')
    const versionOnly = upstream(92, { artifactDeclarations: [declarationFor('api', 'contracts/no-export.json', noExport.digest)] })
    assertWaiting(evaluate({ root, issue: versionOnly, conditions: interfaceCondition }), '未提供所需接口')
    const interfaceOnly = upstream(93, { artifactDeclarations: [declarationFor('api', 'contracts/slow.json', slowVersion.digest)] })
    assertWaiting(evaluate({ root, issue: interfaceOnly, conditions: versionCondition }), '版本不匹配')
    const interfaceReady = evaluate({ root, issue: upstream(92, { artifactDeclarations: [declarationFor('api', 'contracts/slow.json', slowVersion.digest)] }), conditions: interfaceCondition })
    assert.equal(interfaceReady.details[0].status, 'ready')
    assert.deepEqual(dependencyBlockersOf(interfaceReady), [])
    const versionReady = evaluate({ root, issue: upstream(93, { artifactDeclarations: [declarationFor('api', 'contracts/good.json', good.digest)] }), conditions: versionCondition })
    assert.equal(versionReady.details[0].status, 'ready')
    assert.deepEqual(dependencyBlockersOf(versionReady), [])
    const combined = [{ ...interfaceCondition[0], dependencyKey: REPO + '#94' }, { ...versionCondition[0], dependencyKey: REPO + '#94' }]
    assertWaiting(evaluate({ root, issue: upstream(94, { artifactDeclarations: [declarationFor('api', 'contracts/no-export.json', noExport.digest)] }), conditions: combined }), '未提供所需接口')
    assertWaiting(evaluate({ root, issue: upstream(94, { artifactDeclarations: [declarationFor('api', 'contracts/slow.json', slowVersion.digest)] }), conditions: combined }), '版本不匹配')
    assert.equal(evaluate({ root, issue: upstream(94, { artifactDeclarations: [declarationFor('api', 'contracts/good.json', good.digest)] }), conditions: combined }).details[0].status, 'ready')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('parseDependencyConditions reads only explicit conditions for actual blockedBy references and keeps the basis', () => {
  const baseRef = parseIssueReference('acme-org/service-alpha#100')
  const dependencies = [REPO + '#99', REPO + '#98', REPO + '#97', REPO + '#96', REPO + '#95']
  const body = [
    '- [ ] 阻塞：等待 #99 接口 planReadiness 就绪后继续',
    '- [ ] 等待 acme-org/service-alpha#98 合入 main 后开始',
    '指定版本：\u0060#97\u0060 需要 1.2.0 及以上',
    '- 联调关系：与 #96 一起联调，契约明确可并行',
    '- [ ] 普通协作：与 #95 对齐接口',
    '等 #96 评审通过后再处理',
    '\u0060\u0060\u0060text',
    '等待 #99 合入 release/9',
    '\u0060\u0060\u0060',
  ].join('\n')
  const conditions = parseDependencyConditions(body, { baseRef, dependencies })
  const for99 = conditions.filter(item => item.dependencyKey === REPO + '#99')
  assert.equal(for99.length, 1)
  assert.equal(for99[0].kind, 'interface')
  assert.equal(for99[0].interfaceName, 'planReadiness')
  assert.ok(for99[0].basis.includes('#99'))
  const for98 = conditions.filter(item => item.dependencyKey === REPO + '#98')
  assert.deepEqual(for98.map(item => item.kind), ['merge'])
  assert.equal(for98[0].branch, 'main')
  const for97 = conditions.filter(item => item.dependencyKey === REPO + '#97')
  assert.deepEqual(for97.map(item => item.kind + ':' + item.version), ['version:1.2.0'])
  const for96 = conditions.filter(item => item.dependencyKey === REPO + '#96')
  assert.deepEqual(for96.map(item => item.kind), ['unknown'])
  assert.equal(conditions.some(item => item.dependencyKey === REPO + '#95'), false, 'plain collaboration mention is not a condition')
})

test('readGitHubIssue keeps completion reason and merged pull request evidence needed by native blocking', async () => {
  const calls = []
  const exec = async (file, args) => {
    calls.push(args)
    if (args.includes('config')) return { code: 1, stdout: '' }
    if (args[0] === 'pr' && args[1] === 'view') return {
      code: 0,
      stdout: JSON.stringify({ number: 501, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main', url: BASE + '/pull/501' }),
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        number: 90, title: '前置单', state: 'CLOSED', stateReason: 'COMPLETED',
        body: '', url: BASE + '/issues/90', labels: [],
        closedByPullRequestsReferences: [{
          id: 'PR_kwDO90', number: 501, repository: { name: 'service-alpha', owner: { login: 'acme-org' } }, url: BASE + '/pull/501',
        }],
      }),
    }
  }
  const issue = await readGitHubIssue({ exec, repoPath: '/repo', ref: parseIssueReference('acme-org/service-alpha#90'), env: {}, ghPath: 'gh' })
  assert.equal(issue.stateReason, 'COMPLETED')
  assert.equal(issue.closedByPullRequestsReferences.length, 1)
  assert.equal(issue.closedByPullRequestsReferences[0].verified, true)
  assert.equal(issue.closedByPullRequestsReferences[0].merged, true)
  assert.equal(issue.closedByPullRequestsReferences[0].baseRefName, 'main')
  const view = calls.find(args => args[0] === 'issue' && args[1] === 'view')
  const fields = view[view.indexOf('--json') + 1].split(',')
  assert.ok(fields.includes('stateReason'))
  assert.ok(fields.includes('closedByPullRequestsReferences'))
  assert.ok(calls.some(args => args[0] === 'pr' && args[1] === 'view' && args[2] === '501'), 'must query the real PR state')
})

function boundSpace(repoPath) {
  return {
    id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath: repoPath, repoName: 'service-alpha',
      remote: { name: 'origin', url: BASE + '.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', sessionId: null },
    },
  }
}

test('takeover and progress re-check release only native completion, merge, interface and version when each real condition arrives', async () => {
  const root = tempDir()
  try {
    const repoPath = path.join(root, 'repo')
    fs.mkdirSync(repoPath, { recursive: true })
    const node = number => ({ number, title: '前置 #' + number, state: 'OPEN', url: BASE + '/issues/' + number })
    const raw = new Map()
    const setRaw = (number, data) => raw.set(number, {
      number, title: '工单 #' + number, state: 'OPEN', body: '', url: BASE + '/issues/' + number, labels: [],
      stateReason: null, closedByPullRequestsReferences: [], subIssues: { nodes: [] }, blockedBy: { nodes: [] },
      ...data,
    })
    setRaw(100, {
      title: '父单', subIssues: { nodes: [101, 102, 103, 104, 105, 106].map(number => ({ ...node(number), state: 'OPEN' })) },
    })
    setRaw(101, { title: '普通原生前置', body: '等待 #90 完成', blockedBy: { nodes: [node(90)] } })
    setRaw(102, { title: '契约明确并行', body: '客户端与后端按公共接口契约并行开发；与 acme-org/service-alpha#91 联调，不等合入。' })
    setRaw(103, { title: '必须真实合入', body: '等待 acme-org/service-alpha#91 合入 main 后开始', blockedBy: { nodes: [node(91)] } })
    setRaw(104, { title: '接口就绪', body: '等待 #92 接口 planReadiness 就绪后开始', blockedBy: { nodes: [node(92)] } })
    setRaw(105, { title: '指定版本', body: '指定版本 1.2.0：等待 #93 提供 1.2.0', blockedBy: { nodes: [node(93)] } })
    setRaw(106, { title: '取消不释放', blockedBy: { nodes: [{ ...node(94), state: 'CLOSED' }] } })
    setRaw(90, { title: '普通前置', state: 'OPEN' })
    setRaw(94, { title: '已取消前置', state: 'CLOSED', stateReason: 'NOT_PLANNED' })

    const artifactLine = (relative, digest) => 'Hive-Artifact: name=api path=' + relative + ' digest=sha256:' + digest
    const sharedTitle = '接口与版本前置'
    const contentDigest = dependencyContentDigest({ title: sharedTitle, body: artifactLine('contracts/api-good.json', '0'.repeat(64)) })
    const noExport = writeManifest(repoPath, 'contracts/api-no-export.json', { name: 'api', version: '1.9.0', exports: [], sourceContentDigest: contentDigest })
    const slow = writeManifest(repoPath, 'contracts/api-slow.json', { name: 'api', version: '1.1.0', exports: ['planReadiness'], sourceContentDigest: contentDigest })
    const good = writeManifest(repoPath, 'contracts/api-good.json', { name: 'api', version: '1.2.0', exports: ['planReadiness'], sourceContentDigest: contentDigest })
    setRaw(91, { title: '合入前置', state: 'CLOSED', stateReason: 'COMPLETED', body: artifactLine('contracts/api-no-export.json', noExport.digest) })
    setRaw(92, { title: sharedTitle, body: artifactLine('contracts/api-no-export.json', noExport.digest) })
    setRaw(93, { title: sharedTitle, body: artifactLine('contracts/api-slow.json', slow.digest) })

    const calls = []
    const pullRequests = new Map([[501, { number: 501, state: 'OPEN', mergedAt: null, baseRefName: 'main', url: BASE + '/pull/501' }]])
    raw.get(91).closedByPullRequestsReferences = [{ id: 'PR_kwDO91', number: 501, repository: { name: 'service-alpha', owner: { login: 'acme-org' } }, url: BASE + '/pull/501' }]
    const exec = async (file, args) => {
      calls.push(args)
      if (args.includes('config')) return { code: 1, stdout: '' }
      if (args[0] === 'issue' && args[1] === 'view') {
        const item = raw.get(Number(args[2]))
        if (!item) throw Object.assign(new Error('not found'), { code: 1 })
        return { code: 0, stdout: JSON.stringify(item) }
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        const item = pullRequests.get(Number(args[2]))
        if (!item) throw Object.assign(new Error('not found'), { code: 1 })
        return { code: 0, stdout: JSON.stringify(item) }
      }
      throw new Error('unexpected command ' + args.join(' '))
    }
    const readIssue = ({ ref, repoPath: repo }) => readGitHubIssue({ exec, repoPath: repo, ref, env: {}, ghPath: 'gh' })
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    const space = boundSpace(repoPath)
    const workspaceRegistry = { get: id => id === 'ws-1' ? { id, path: repoPath, title: 'w', sessionIds: ['session-main-1'] } : undefined, list: () => [] }
    const agent = {
      session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: repoPath }, readEvents: async () => [
        { type: 'turn/start', seq: 1, data: {} },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#100 并开工' }] } },
      ] },
      model: { current: () => ({ provider: 'mock', model: 'm' }) },
    }
    const common = { listSpaces: () => [space], workspaceRegistry, intakeStore, readIssue, agent, reference: 'acme-org/service-alpha#100' }
    const byNumber = result => Object.fromEntries(result.plan.items.filter(item => item.number).map(item => [item.number, item]))
    const initial = byNumber(await executeTakeover(common))
    assert.equal(initial[102].executableScope, 'ready', 'clear contract with no native block runs in parallel')
    assert.equal(initial[101].executableScope, 'takeover-blocked')
    assert.equal(initial[103].executableScope, 'takeover-blocked')
    assert.equal(initial[104].executableScope, 'takeover-blocked')
    assert.equal(initial[105].executableScope, 'takeover-blocked')
    assert.equal(initial[106].executableScope, 'takeover-blocked')
    assert.equal(initial[101].dependencyDetails[0].status, 'waiting')
    assert.equal(initial[105].dependencyDetails[0].blockers.some(line => line.includes('版本不匹配')), true, 'interface export must not substitute required version: ' + JSON.stringify(initial[105].dependencyDetails))
    assert.equal(initial[104].dependencyDetails[0].blockers.some(line => line.includes('未提供所需接口')), true, 'version must not substitute interface readiness')
    assert.equal(initial[103].dependencyDetails[0].blockers.some(line => line.includes('合入')), true, 'artifact must not substitute real merge')
    assert.equal(initial[103].artifactRequirements.length, 0)
    assert.equal(initial[101].dependencyDetails[0].conditions[0].kind, 'completion')
    assert.ok(initial[101].dependencyDetails[0].conditions[0].basis.includes('#90'))
    assert.equal(initial[103].dependencyDetails[0].conditions[0].kind, 'merge')
    assert.equal(initial[104].dependencyDetails[0].conditions[0].kind, 'interface')
    assert.equal(initial[105].dependencyDetails[0].conditions[0].kind, 'version')
    const before = intakeStore.getTakeover({ repoKey: REPO, number: 100 })
    const scopeBefore = structuredClone(before.plan.scope)
    const startBefore = structuredClone(before.startIntent)

    // Only real facts change: completed native issue, merged PR on main, interface export, higher version.
    setRaw(90, { state: 'CLOSED', stateReason: 'COMPLETED' })
    pullRequests.set(501, { number: 501, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main', url: BASE + '/pull/501' })
    setRaw(92, { title: sharedTitle, body: artifactLine('contracts/api-good.json', good.digest) })
    setRaw(93, { title: sharedTitle, body: artifactLine('contracts/api-good.json', good.digest) })
    await executeProgressQuery(common)
    const after = byNumber(intakeStore.getTakeover({ repoKey: REPO, number: 100 }))
    for (const number of [101, 103, 104, 105]) {
      assert.equal(after[number].executableScope, 'ready', '#' + number + ': ' + JSON.stringify(after[number].dependencyDetails, null, 2))
    }
    assert.equal(after[102].executableScope, 'ready')
    assert.equal(after[106].executableScope, 'takeover-blocked', 'cancelled prerequisite never counts as success')
    assert.ok(after[106].dependencyDetails[0].blockers.some(line => line.includes('取消')))
    const stored = intakeStore.getTakeover({ repoKey: REPO, number: 100 })
    assert.deepEqual(stored.plan.scope, scopeBefore)
    assert.deepEqual(stored.startIntent, startBefore)
    assert.equal(stored.plan.items.find(item => item.number === 105).dependencyConditions[0].kind, 'version')
    assert.ok(calls.filter(args => args[0] === 'pr' && args[1] === 'view').length >= 2, 'takeover and re-check both resolve the real PR through gh')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
