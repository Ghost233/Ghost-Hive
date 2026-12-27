import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseDependencyConditions, evaluateArtifactSet, dependencyBlockersOf } from '../../plugin/dsh-ghost-hive/lib/artifact-dependency.js'
import { readGitHubIssue, parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

const REPO = 'github.com/acme-org/service-alpha'
const BASE = 'https://github.com/acme-org/service-alpha'
const NOW = new Date('2026-12-21T00:00:00Z')
const CONTENT = 'c'.repeat(64)
function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-boundary-')) }
function upstream(overrides = {}) {
  return { key: REPO + '#99', repoKey: REPO, owner: 'acme-org', repo: 'service-alpha', number: 99, title: '前置', state: 'OPEN', stateReason: null, url: BASE + '/issues/99', contentDigest: CONTENT, artifactDeclarations: [], artifactRequirements: [], ...overrides }
}
function evaluate(issue, { root = tempDir(), requirements = [], conditions = [] } = {}) {
  return evaluateArtifactSet({ dependencies: [{ issue, repoPath: root }], requirements, conditions, now: NOW })
}
function writeManifest(root, relative, value) {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}
function declaration(pathName, digest, name = 'api') { return { name, path: pathName, digest, evidence: null, expires: null, error: null } }

test('upstream declaration alone does not impose Hive-Requires on a downstream that never required an artifact', () => {
  const root = tempDir()
  const digest = writeManifest(root, 'contracts/api.json', { name: 'api', version: '1.0.0', exports: ['x'], sourceContentDigest: CONTENT })
  const declared = upstream({ artifactDeclarations: [declaration('contracts/api.json', digest)] })
  const open = evaluate(declared, { root })
  assert.equal(open.details[0].status, 'waiting')
  assert.equal(dependencyBlockersOf(open).some(line => line.includes('Hive-Requires')), false, dependencyBlockersOf(open).join(' | '))
  assert.equal(dependencyBlockersOf(open).some(line => line.includes('未完成')), true)
  const done = evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED', artifactDeclarations: [declaration('contracts/api.json', digest)] }), { root })
  assert.equal(done.details[0].status, 'ready', JSON.stringify(done, null, 2))
  const required = evaluate(declared, { root, requirements: [{ dependencyKey: REPO + '#99', name: 'api', version: '1.0.0', export: null, error: null }] })
  assert.equal(required.details[0].status, 'ready')
  const missingRequirementInfo = evaluate(declared, { root, requirements: [{ dependencyKey: REPO + '#99', name: 'api', version: '1.0.0', export: 'missing', error: null }] })
  assert.equal(missingRequirementInfo.details[0].status, 'waiting')
})

test('COMPLETED closure is not enough when acceptance items remain open, while checked items and fenced examples are respected', () => {
  const open = evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED', body: '- [ ] 集成测试通过\n- [x] 文档' }))
  assert.notEqual(open.details[0].status, 'ready')
  assert.ok(dependencyBlockersOf(open).some(line => line.includes('未勾选') || line.includes('未完成交付')), dependencyBlockersOf(open).join(' | '))
  const checked = evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED', body: '- [x] 集成测试通过\n- [x] 文档' }))
  assert.equal(checked.details[0].status, 'ready')
  const fenced = evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED', body: '```md\n- [ ] 示例，不是实际验收项\n```' }))
  assert.equal(fenced.details[0].status, 'ready')
})

test('only explicit required acceptance sections gate completion; optional, follow-up and unrelated lists do not', () => {
  const done = body => evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED', body })).details[0].status
  assert.equal(done('## 验收标准\n- [x] 已交付\n## 可选后续\n- [ ] 新功能'), 'ready')
  assert.equal(done('# 交付\n## Acceptance criteria\n- [x] delivered\n## Future work\n- [ ] later'), 'ready')
  assert.equal(done('## 验收标准\n- [x] 已交付\n### 可选后续\n- [ ] 子项'), 'ready')
  assert.equal(done('## 验收标准（可选）\n- [ ] 可选加分项'), 'ready')
  assert.equal(done('## 备注\n- [ ] 待讨论\n## 验收标准\n- [x] 已交付'), 'ready')
  assert.equal(done('## 背景\n- [ ] 非验收清单项\n## 验收标准\n- [x] 已交付'), 'ready')
  const requiredOpen = evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED', body: '## 验收标准\n- [x] 已交付\n- [ ] 必需验收项' }))
  assert.equal(requiredOpen.details[0].status, 'waiting')
  assert.ok(dependencyBlockersOf(requiredOpen).some(line => line.includes('未勾选')))
  assert.equal(done('## 可选后续\n- [ ] later\n## 验收标准\n- [ ] required'), 'waiting')
})

test('COMPLETED closure waits or stays unknown while its own native or artifact conditions are unmet', () => {
  const nativeOpen = evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED', blockedBy: [{ key: REPO + '#98', state: 'OPEN' }] }))
  assert.notEqual(nativeOpen.details[0].status, 'ready')
  assert.ok(dependencyBlockersOf(nativeOpen).some(line => line.includes('前置') || line.includes('阻塞')), dependencyBlockersOf(nativeOpen).join(' | '))
  const ownRequirement = evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED', artifactRequirements: [{ dependencyKey: REPO + '#97', name: 'api', version: '1.0.0', export: null, error: null }] }))
  assert.notEqual(ownRequirement.details[0].status, 'ready')
  const ownExplicit = evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED', dependencyConditions: [{ dependencyKey: REPO + '#96', kind: 'merge', branch: 'main', basis: '等待合入 main' }] }))
  assert.equal(ownExplicit.details[0].status, 'unknown')
})

test('a completed prerequisite verifies its own artifact requirements through resolved real evidence', () => {
  const root = tempDir()
  const digest = writeManifest(root, 'contracts/api.json', { name: 'api', version: '1.2.0', exports: ['x'], sourceContentDigest: CONTENT })
  const a = upstream({ number: 97, key: REPO + '#97', artifactDeclarations: [declaration('contracts/api.json', digest)] })
  const requirementFor = version => [{ dependencyKey: REPO + '#97', name: 'api', version, export: null, error: null }]
  const completedB = (requirements, resolvedBlockedBy) => upstream({
    number: 96, key: REPO + '#96', state: 'CLOSED', stateReason: 'COMPLETED',
    artifactRequirements: requirements,
    blockedBy: [{ number: 97, state: 'CLOSED', url: BASE + '/issues/97' }],
    resolvedBlockedBy,
  })
  const ready = evaluate(completedB(requirementFor('1.0.0'), [{ issue: a, repoPath: root }]), { root })
  assert.equal(ready.details[0].status, 'ready', JSON.stringify(ready, null, 2))
  const unmet = evaluate(completedB(requirementFor('2.0.0'), [{ issue: a, repoPath: root }]), { root })
  assert.equal(unmet.details[0].status, 'waiting')
  assert.ok(dependencyBlockersOf(unmet).some(line => line.includes('版本不足')), dependencyBlockersOf(unmet).join(' | '))
  const unreadable = evaluate(completedB(requirementFor('1.0.0'), [{ issue: { number: 97, key: REPO + '#97', state: 'OPEN' }, repoPath: root, readError: '读取失败' }]), { root })
  assert.equal(unreadable.details[0].status, 'unknown')
  assert.ok(dependencyBlockersOf(unreadable).some(line => line.includes('读取失败')), dependencyBlockersOf(unreadable).join(' | '))
})

test('negative sentences never become blockers or evidence requirements', () => {
  const baseRef = parseIssueReference('acme-org/service-alpha#100')
  const deps = [REPO + '#99', REPO + '#98', REPO + '#97', REPO + '#96']
  const body = [
    '- 与 #99 联调，无须合入，也不必等待其完成。',
    '- #98 不构成阻塞，可直接开工。',
    '- 无需等待 #97 接口就绪。',
    '- 与 #96 普通协作，不作为前置依赖。',
  ].join('\n')
  assert.deepEqual(parseDependencyConditions(body, { baseRef, dependencies: deps }), [])
})

test('version wording keeps at-least as a range and an explicit specified version as exact', () => {
  const baseRef = parseIssueReference('acme-org/service-alpha#100')
  const deps = [REPO + '#99', REPO + '#98']
  const parsed = parseDependencyConditions('等待 #99 版本至少 1.2.0 的契约；等待 #98 指定版本 1.2.0', { baseRef, dependencies: deps })
  const atLeast = parsed.find(item => item.dependencyKey === REPO + '#99')
  const exact = parsed.find(item => item.dependencyKey === REPO + '#98')
  assert.equal(atLeast?.operator, 'gte')
  assert.equal(exact?.operator, 'exact')
  const root = tempDir()
  const digest = writeManifest(root, 'contracts/api.json', { name: 'api', version: '1.3.0', exports: ['x'], sourceContentDigest: CONTENT })
  const issue = upstream({ artifactDeclarations: [declaration('contracts/api.json', digest)] })
  assert.equal(evaluate(issue, { root, conditions: [{ ...atLeast, dependencyKey: REPO + '#99' }] }).details[0].status, 'ready')
  const exactResult = evaluate(issue, { root, conditions: [{ ...exact, dependencyKey: REPO + '#99' }] })
  assert.equal(exactResult.details[0].status, 'waiting', JSON.stringify(exactResult, null, 2))
  assert.ok(dependencyBlockersOf(exactResult).some(line => line.includes('版本不匹配')), dependencyBlockersOf(exactResult).join(' | '))
})

test('ordinary native blocker text cannot downgrade an explicit merge condition into an extra completion condition', () => {
  const baseRef = parseIssueReference('acme-org/service-alpha#100')
  const deps = [REPO + '#99']
  const body = ['等待 #99 合入 main 后开始。', '普通原生引用：#99 阻塞。'].join('\n')
  const conditions = parseDependencyConditions(body, { baseRef, dependencies: deps })
  assert.deepEqual(conditions.map(item => item.kind), ['merge'])
  const merged = upstream({ state: 'OPEN', closedByPullRequestsReferences: [{ number: 501, state: 'MERGED', merged: true, mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main', verified: true }] })
  const result = evaluate(merged, { conditions })
  assert.equal(result.details[0].status, 'ready', JSON.stringify(result, null, 2))
})

test('unknown or incomplete explicit conditions stay unknown instead of guessing completion or any branch', () => {
  const baseRef = parseIssueReference('acme-org/service-alpha#100')
  const deps = [REPO + '#99']
  const missingBranch = parseDependencyConditions('等待 #99 合入后启动。', { baseRef, dependencies: deps })
  assert.equal(missingBranch[0].kind, 'merge')
  assert.equal(missingBranch[0].error !== null, true)
  const missingVersion = parseDependencyConditions('等待 #99 指定版本。', { baseRef, dependencies: deps })
  assert.equal(missingVersion[0].kind, 'version')
  assert.equal(missingVersion[0].error !== null, true)
  assert.equal(evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED' }), { conditions: missingBranch }).details[0].status, 'unknown')
  assert.equal(evaluate(upstream({ state: 'CLOSED', stateReason: 'COMPLETED' }), { conditions: missingVersion }).details[0].status, 'unknown')
  const vague = parseDependencyConditions('至少 #99 配合一次即可。', { baseRef, dependencies: deps })
  assert.deepEqual(vague, [])
  const review = parseDependencyConditions('等待 #99 评审通过后继续。', { baseRef, dependencies: deps })
  assert.deepEqual(review.map(item => item.kind), ['unknown'])
})

test('readGitHubIssue resolves minimal real PR references through the trusted gh route and rejects mismatched identity', async () => {
  const calls = []
  const baseIssue = {
    number: 90, title: '前置单', state: 'CLOSED', stateReason: 'COMPLETED', body: '', labels: [], url: BASE + '/issues/90',
    closedByPullRequestsReferences: [{ id: 'PR_kwDO123', number: 501, repository: { name: 'service-alpha', owner: { login: 'acme-org' } }, url: BASE + '/pull/501' }],
  }
  let prResponse = { number: 501, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main', url: BASE + '/pull/501' }
  const exec = async (file, args, options) => {
    calls.push({ file, args, options })
    if (args.includes('config')) return { code: 1, stdout: '' }
    if (args[0] === 'issue' && args[1] === 'view') return { code: 0, stdout: JSON.stringify(baseIssue) }
    if (args[0] === 'pr' && args[1] === 'view') return { code: 0, stdout: JSON.stringify(prResponse) }
    throw new Error('unexpected gh invocation: ' + args.join(' '))
  }
  const read = () => readGitHubIssue({ exec, repoPath: '/repo', ref: parseIssueReference('acme-org/service-alpha#90'), env: { GH_TOKEN: 'secret', PATH: '/usr/bin' }, ghPath: '/trusted/gh' })
  const issue = await read()
  assert.equal(issue.closedByPullRequestsReferences.length, 1)
  assert.equal(issue.closedByPullRequestsReferences[0].verified, true)
  assert.equal(issue.closedByPullRequestsReferences[0].merged, true)
  assert.equal(issue.closedByPullRequestsReferences[0].baseRefName, 'main')
  assert.equal(issue.closedByPullRequestsReferences[0].repoKey, REPO)
  const prCall = calls.find(call => call.args[0] === 'pr' && call.args[1] === 'view')
  assert.ok(prCall, 'must query actual PR state through gh pr view')
  assert.equal(prCall.file, '/trusted/gh')
  assert.equal(prCall.options.env.GH_TOKEN, undefined)
  assert.deepEqual(prCall.args.slice(0, 5), ['pr', 'view', '501', '--repo', 'github.com/acme-org/service-alpha'])
  const conditions = [{ dependencyKey: REPO + '#90', kind: 'merge', branch: 'main', basis: '合入 main' }]
  assert.equal(evaluate(upstream({ number: 90, key: REPO + '#90', state: 'CLOSED', stateReason: 'COMPLETED', closedByPullRequestsReferences: issue.closedByPullRequestsReferences }), { conditions }).details[0].status, 'ready')

  prResponse = { number: 501, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main', url: 'https://github.com/other-org/other-repo/pull/501' }
  const mismatched = await read()
  assert.equal(mismatched.closedByPullRequestsReferences[0].verified, false)
  assert.equal(mismatched.closedByPullRequestsReferences[0].merged, false)
  const rejected = evaluate(upstream({ number: 90, key: REPO + '#90', state: 'CLOSED', stateReason: 'COMPLETED', closedByPullRequestsReferences: mismatched.closedByPullRequestsReferences }), { conditions })
  assert.equal(rejected.details[0].status, 'unknown', JSON.stringify(rejected, null, 2))
  assert.ok(dependencyBlockersOf(rejected).some(line => line.includes('身份') || line.includes('未核实')), dependencyBlockersOf(rejected).join(' | '))

  prResponse = { number: 999, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main', url: BASE + '/pull/999' }
  const wrongNumber = await read()
  assert.equal(wrongNumber.closedByPullRequestsReferences[0].verified, false)
})
