import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseArtifactMetadata, parseDependencyConditions, compareVersions, evaluateArtifactSet, dependencyBlockersOf, dependencyContentDigest } from '../plugin/dsh-ghost-hive/lib/artifact-dependency.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeProgressQuery } from '../plugin/dsh-ghost-hive/lib/intake.js'

const CONTENT = 'c'.repeat(64)

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-artifact-test-'))
}

function writeManifest(root, relative, manifest) {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
  const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  return { file, digest }
}

function manifest(overrides = {}) {
  return { name: 'hive-contract', version: '1.3.0', exports: ['planReadiness'], sourceContentDigest: CONTENT, ...overrides }
}

function declaration(overrides = {}) {
  return {
    name: 'hive-contract', path: 'contracts/hive.json', digest: 'a'.repeat(64),
    evidence: 'https://github.com/acme-org/service-alpha/actions/runs/1', expires: null, error: null,
    ...overrides,
  }
}

function upstream(overrides = {}) {
  return {
    key: 'github.com/acme-org/service-alpha#99',
    repoKey: 'github.com/acme-org/service-alpha',
    owner: 'acme-org', repo: 'service-alpha', number: 99,
    title: '上游契约', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/99',
    contentDigest: CONTENT,
    artifactDeclarations: [],
    artifactRequirements: [],
    ...overrides,
  }
}

function requirement(overrides = {}) {
  return {
    dependencyKey: 'github.com/acme-org/service-alpha#99',
    name: 'hive-contract', version: '1.2.0', export: 'planReadiness', error: null,
    ...overrides,
  }
}

function evaluate({ root, upstreamIssue, requirements = [requirement()], repoMissing = false, now = new Date('2026-12-21T00:00:00Z') }) {
  return evaluateArtifactSet({ dependencies: [{ issue: upstreamIssue, repoPath: root, repoMissing }], requirements, now })
}

test('artifact metadata parses declarations and requirements, normalizes evidence URLs, and reports malformed lines', () => {
  const { declarations, requirements, errors } = parseArtifactMetadata([
    'Hive-Artifact: name=hive-contract path=contracts/hive.json digest=sha256:' + 'b'.repeat(64) + ' evidence=https://user:pass@example.invalid/run/1?token=secret#frag expires=2026-12-31T00:00:00Z',
    'Hive-Requires: acme-org/service-alpha#99 hive-contract@1.2.0#planReadiness',
    'Hive-Requires: #99 broken@',
    'Hive-Artifact: name=bad path=../escape digest=nope',
  ].join('\n'))
  assert.equal(declarations.length, 2)
  assert.equal(declarations[0].name, 'hive-contract')
  assert.equal(declarations[0].digest, 'b'.repeat(64))
  assert.equal(declarations[0].evidence, 'https://example.invalid/run/1')
  assert.equal(declarations[1].error.includes('path'), true)
  assert.equal(requirements.length, 2)
  assert.equal(requirements[0].dependencyKey, 'github.com/acme-org/service-alpha#99')
  assert.equal(requirements[1].error.includes('前置引用'), true)
  assert.equal(errors.length, 2)
})

test('fenced examples never activate artifact declarations or requirements', () => {
  const body = [
    '```text',
    'Hive-Artifact: name=hive-contract path=contracts/hive.json digest=sha256:' + 'a'.repeat(64),
    'Hive-Requires: acme-org/service-alpha#99 hive-contract@1.2.0',
    '```',
    '~~~',
    'Hive-Requires: acme-org/service-alpha#99 other@9.9.9',
    '~~~',
    'Hive-Requires: acme-org/service-alpha#99 hive-contract@1.2.0#planReadiness',
  ].join('\n')
  const { declarations, requirements } = parseArtifactMetadata(body)
  assert.equal(declarations.length, 0)
  assert.equal(requirements.length, 1)
  assert.equal(requirements[0].name, 'hive-contract')
})

test('artifact metadata lines are not reinterpreted as prose conditions; real prose conditions and format errors remain', () => {
  const baseRef = { owner: 'acme-org', repo: 'service-alpha', repoKey: 'github.com/acme-org/service-alpha' }
  const dependencyKey = 'github.com/acme-org/service-alpha#99'
  const metadata = [
    'Hive-Artifact: name=hive-contract path=contracts/hive.json digest=sha256:' + 'a'.repeat(64),
    'Hive-Requires: acme-org/service-alpha#99 hive-contract@1.2.0#planReadiness',
    'Hive-Requires: #99 broken@',
  ]
  const metadataOnly = parseDependencyConditions(metadata.join('\n'), { baseRef, dependencies: [dependencyKey] })
  assert.deepEqual(metadataOnly, [])
  const { errors } = parseArtifactMetadata(metadata.join('\n'))
  assert.equal(errors.length, 1)
  assert.match(errors[0], /产物需为 name@version/)

  const withCompletion = parseDependencyConditions([...metadata, '等待 #99 完成后开始'].join('\n'), { baseRef, dependencies: [dependencyKey] })
  assert.deepEqual(withCompletion.map(item => [item.kind, item.inferred, item.basis]), [['completion', false, '等待 #99 完成后开始']])
  const withMerge = parseDependencyConditions([...metadata, '等待 #99 合入 main 后开始'].join('\n'), { baseRef, dependencies: [dependencyKey] })
  assert.deepEqual(withMerge.map(item => [item.kind, item.branch, item.basis]), [['merge', 'main', '等待 #99 合入 main 后开始']])
  const nativeOnly = parseDependencyConditions('纯原生阻塞，无其他说明', { baseRef, dependencies: [dependencyKey] })
  assert.deepEqual(nativeOnly, [])
})

test('content digest ignores published artifact declarations but changes with substantive content', () => {
  const title = '契约单'
  const substantive = '## 要求\n- 提供 planReadiness\n- 保持只读'
  const without = dependencyContentDigest({ title, body: substantive })
  const withDeclaration = dependencyContentDigest({ title, body: substantive + '\n\nHive-Artifact: name=hive-contract path=contracts/hive.json digest=sha256:' + 'a'.repeat(64) })
  const changed = dependencyContentDigest({ title, body: substantive + '\n- 新增要求' })
  const retitled = dependencyContentDigest({ title: title + ' v2', body: substantive })
  assert.equal(without, withDeclaration)
  assert.notEqual(without, changed)
  assert.notEqual(without, retitled)
  const fenced = (line) => substantive + '\n```text\n' + line + '\n```'
  assert.notEqual(
    dependencyContentDigest({ title, body: fenced('Hive-Artifact: name=x path=y digest=sha256:' + 'a'.repeat(64)) }),
    dependencyContentDigest({ title, body: fenced('Hive-Artifact: name=x path=z digest=sha256:' + 'b'.repeat(64)) }),
  )
})

test('versions compare numerically with prereleases below releases', () => {
  assert.equal(compareVersions('1.2.0', '1.2.0'), 0)
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1)
  assert.equal(compareVersions('1.2.0', '1.3'), -1)
  assert.equal(compareVersions('2.0.0-rc.1', '2.0.0'), -1)
  assert.equal(compareVersions('nope', '1.0.0'), null)
})

test('a real consumable contract at the required version releases the dependency even while upstream is open', () => {
  const root = tempDir()
  const { digest } = writeManifest(root, 'contracts/hive.json', manifest())
  const result = evaluate({ root, upstreamIssue: upstream({ artifactDeclarations: [declaration({ digest })] }) })
  assert.equal(result.details[0].status, 'ready')
  assert.equal(result.details[0].artifacts[0].availableVersion, '1.3.0')
  assert.equal(result.details[0].artifacts[0].digestVerified, true)
  assert.equal(result.details[0].artifacts[0].exportVerified, true)
  assert.deepEqual(dependencyBlockersOf(result), [])
  fs.rmSync(root, { recursive: true, force: true })
})

test('an upstream that only passed self-tests (no artifact) still waits even when closed', () => {
  const root = tempDir()
  const result = evaluate({ root, upstreamIssue: upstream({ state: 'CLOSED', artifactDeclarations: [] }) })
  assert.equal(result.details[0].status, 'waiting')
  assert.equal(dependencyBlockersOf(result).some(line => line.includes('未声明产物')), true)
  fs.rmSync(root, { recursive: true, force: true })
})

test('digest mismatch, low version, missing export, expiry and changed upstream content all block release', () => {
  const cases = [
    { name: 'digest', manifest: manifest(), declaration: { digest: 'd'.repeat(64) }, upstream: {}, expect: '摘要不匹配' },
    { name: 'version', manifest: manifest({ version: '1.1.0' }), declaration: {}, upstream: {}, expect: '版本不足' },
    { name: 'export', manifest: manifest({ exports: ['other'] }), declaration: {}, upstream: {}, expect: '未提供所需接口' },
    { name: 'expired', manifest: manifest(), declaration: { expires: '2026-12-01T00:00:00Z' }, upstream: {}, expect: '已过期' },
    { name: 'stale', manifest: manifest(), declaration: {}, upstream: { contentDigest: 'e'.repeat(64) }, expect: '证据过期' },
  ]
  for (const item of cases) {
    const root = tempDir()
    const { digest } = writeManifest(root, 'contracts/hive.json', item.manifest)
    const result = evaluate({ root, upstreamIssue: upstream({ ...item.upstream, artifactDeclarations: [declaration({ digest, ...item.declaration })] }) })
    assert.equal(result.details[0].status, 'waiting', item.name)
    assert.equal(dependencyBlockersOf(result).some(line => line.includes(item.expect)), true, item.name + ': ' + dependencyBlockersOf(result).join(' | '))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('missing file, symlink escape, directory, oversized file, hidden metadata, unbound repo and missing requirement never release', () => {
  const root = tempDir()
  fs.mkdirSync(path.join(root, 'contracts'), { recursive: true })
  const missing = evaluate({ root, upstreamIssue: upstream({ artifactDeclarations: [declaration()] }) })
  assert.equal(dependencyBlockersOf(missing).some(line => line.includes('产物文件不可用')), true)
  const outside = path.join(tempDir(), 'outside.json')
  fs.writeFileSync(outside, JSON.stringify(manifest()))
  fs.symlinkSync(outside, path.join(root, 'contracts/link.json'))
  const linked = evaluate({ root, upstreamIssue: upstream({ artifactDeclarations: [declaration({ path: 'contracts/link.json' })] }) })
  assert.equal(dependencyBlockersOf(linked).some(line => line.includes('符号链接')), true)
  const directory = evaluate({ root, upstreamIssue: upstream({ artifactDeclarations: [declaration({ path: 'contracts' })] }) })
  assert.equal(dependencyBlockersOf(directory).some(line => line.includes('普通文件')), true)
  fs.writeFileSync(path.join(root, 'contracts/big.json'), Buffer.alloc(300 * 1024, 0x20))
  const big = evaluate({ root, upstreamIssue: upstream({ artifactDeclarations: [declaration({ path: 'contracts/big.json' })] }) })
  assert.equal(dependencyBlockersOf(big).some(line => line.includes('大小上限')), true)
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, '.git/config'), 'secret')
  const hidden = evaluate({ root, upstreamIssue: upstream({ artifactDeclarations: [declaration({ path: '.git/config' })] }) })
  assert.equal(dependencyBlockersOf(hidden).some(line => line.includes('隐藏或敏感')), true)
  const unbound = evaluate({ root, upstreamIssue: upstream(), repoMissing: true })
  assert.equal(unbound.details[0].status, 'unknown')
  const noRequirement = evaluate({ root, upstreamIssue: upstream(), requirements: [] })
  assert.equal(dependencyBlockersOf(noRequirement).some(line => line.includes('未完成')), true)
  const declaredWithoutRequirement = evaluate({ root, upstreamIssue: upstream({ artifactDeclarations: [declaration({ digest: 'a'.repeat(64) })] }), requirements: [] })
  assert.equal(declaredWithoutRequirement.details[0].status, 'waiting')
  assert.equal(dependencyBlockersOf(declaredWithoutRequirement).some(line => line.includes('未声明所需产物版本')), false)
  assert.equal(dependencyBlockersOf(declaredWithoutRequirement).some(line => line.includes('未完成')), true)
  fs.rmSync(root, { recursive: true, force: true })
})

function boundSpace(repoPath) {
  return {
    id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath: repoPath, repoName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', sessionId: null },
    },
  }
}

function issue(overrides = {}) {
  return {
    number: 100, title: '主单', bodyExcerpt: '', bodyTruncated: false, state: 'OPEN', labels: [],
    url: 'https://github.com/acme-org/service-alpha/issues/100', author: 'ghost233',
    updatedAt: '2026-12-21T10:00:00Z',
    ...overrides,
  }
}

function integrationFixture(root) {
  const repoPath = path.join(root, 'repo')
  fs.mkdirSync(repoPath, { recursive: true })
  const { digest } = writeManifest(repoPath, 'contracts/hive.json', manifest({ version: '1.2.0' }))
  const parentRef = { key: 'github.com/acme-org/service-alpha#100', repoKey: 'github.com/acme-org/service-alpha', owner: 'acme-org', repo: 'service-alpha', number: 100 }
  const childEarly = { key: 'github.com/acme-org/service-alpha#101', repoKey: parentRef.repoKey, owner: 'acme-org', repo: 'service-alpha', number: 101 }
  const childBlocked = { key: 'github.com/acme-org/service-alpha#102', repoKey: parentRef.repoKey, owner: 'acme-org', repo: 'service-alpha', number: 102 }
  const childFree = { key: 'github.com/acme-org/service-alpha#103', repoKey: parentRef.repoKey, owner: 'acme-org', repo: 'service-alpha', number: 103 }
  const depRef = { key: 'github.com/acme-org/service-alpha#99', repoKey: parentRef.repoKey, owner: 'acme-org', repo: 'service-alpha', number: 99 }
  const selfTestedRef = { key: 'github.com/acme-org/service-alpha#98', repoKey: parentRef.repoKey, owner: 'acme-org', repo: 'service-alpha', number: 98 }
  const issues = new Map([
    [parentRef.key, issue({ number: 100, title: '父单', subIssues: [childEarly, childBlocked, childFree].map(c => ({ ...c, title: '子 ' + c.number, state: 'OPEN' })) })],
    [childEarly.key, issue({ number: 101, title: '提前开工', blockedBy: [{ ...depRef, title: '上游契约', state: 'OPEN' }], artifactRequirements: [requirement()] })],
    [childBlocked.key, issue({ number: 102, title: '仅自测', blockedBy: [{ ...selfTestedRef, title: '自测通过无产物', state: 'CLOSED' }], artifactRequirements: [requirement({ dependencyKey: selfTestedRef.key })] })],
    [childFree.key, issue({ number: 103, title: '无关单' })],
    [depRef.key, issue({ number: 99, title: '上游契约', state: 'OPEN', contentDigest: CONTENT, artifactDeclarations: [declaration({ digest })] })],
    [selfTestedRef.key, issue({ number: 98, title: '自测通过无产物', state: 'CLOSED', labels: ['self-test-passed'], artifactDeclarations: [] })],
  ])
  const readIssue = async ({ ref }) => {
    assert.ok(issues.has(ref.key), 'unexpected read ' + ref.key)
    return issues.get(ref.key)
  }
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
  return { repoPath, parentRef, issues, readIssue, intakeStore, space, workspaceRegistry, agent }
}

test('a blocked child waits for a usable artifact while an unrelated child stays ready, and a valid contract allows early start', async () => {
  const root = tempDir()
  const fixture = integrationFixture(root)
  const result = await executeTakeover({ listSpaces: () => [fixture.space], workspaceRegistry: fixture.workspaceRegistry, intakeStore: fixture.intakeStore, readIssue: fixture.readIssue, agent: fixture.agent, reference: 'acme-org/service-alpha#100' })
  const early = result.plan.items.find(item => item.number === 101)
  const blocked = result.plan.items.find(item => item.number === 102)
  const free = result.plan.items.find(item => item.number === 103)
  assert.equal(early.executableScope, 'ready')
  assert.equal(early.dependencyDetails[0].status, 'ready')
  assert.equal(early.dependencyDetails[0].artifacts[0].requiredVersion, '1.2.0')
  assert.equal(early.dependencyDetails[0].artifacts[0].evidence, 'https://github.com/acme-org/service-alpha/actions/runs/1')
  assert.equal(blocked.executableScope, 'takeover-blocked')
  assert.equal(free.executableScope, 'ready')
  const stored = fixture.intakeStore.listTakeovers().find(record => record.number === 100)
  assert.equal(stored.plan.items.find(item => item.number === 101).dependencyDetails[0].status, 'ready')
  fs.rmSync(root, { recursive: true, force: true })
})

test('progress query re-checks the same plan: ready becomes invalid, while an unrelated item stays ready', async () => {
  const root = tempDir()
  const fixture = integrationFixture(root)
  const before = await executeTakeover({ listSpaces: () => [fixture.space], workspaceRegistry: fixture.workspaceRegistry, intakeStore: fixture.intakeStore, readIssue: fixture.readIssue, agent: fixture.agent, reference: 'acme-org/service-alpha#100' })
  const scopeBefore = structuredClone(before.plan.scope)
  const includedBefore = before.plan.items.filter(item => item.included).map(item => item.key).sort()
  const startBefore = structuredClone(fixture.intakeStore.getTakeover(fixture.parentRef).startIntent)
  const first = await executeProgressQuery({ listSpaces: () => [fixture.space], workspaceRegistry: fixture.workspaceRegistry, intakeStore: fixture.intakeStore, readIssue: fixture.readIssue, agent: fixture.agent, reference: 'acme-org/service-alpha#100' })
  assert.deepEqual(first.recheck, { checked: 2, ready: 1, waiting: 1, unknown: 0 })
  let record = fixture.intakeStore.getTakeover(fixture.parentRef)
  assert.equal(record.plan.items.find(item => item.number === 101).executableScope, 'ready')
  assert.equal(record.plan.items.find(item => item.number === 103).executableScope, 'ready')
  // The contract stops being consumable: same declaration, changed file.
  const rewritten = writeManifest(fixture.repoPath, 'contracts/hive.json', manifest({ version: '1.1.0' }))
  fixture.issues.get('github.com/acme-org/service-alpha#99').artifactDeclarations[0].digest = rewritten.digest
  const second = await executeProgressQuery({ listSpaces: () => [fixture.space], workspaceRegistry: fixture.workspaceRegistry, intakeStore: fixture.intakeStore, readIssue: fixture.readIssue, agent: fixture.agent, reference: 'acme-org/service-alpha#100' })
  assert.equal(second.recheck.ready, 0)
  record = fixture.intakeStore.getTakeover(fixture.parentRef)
  const broken = record.plan.items.find(item => item.number === 101)
  assert.equal(broken.executableScope, 'takeover-blocked')
  assert.equal(broken.dependencyDetails[0].blockers.some(line => line.includes('版本不足')), true)
  assert.equal(record.plan.items.find(item => item.number === 103).executableScope, 'ready')
  fs.rmSync(path.join(fixture.repoPath, 'contracts/hive.json'))
  await executeProgressQuery({ listSpaces: () => [fixture.space], workspaceRegistry: fixture.workspaceRegistry, intakeStore: fixture.intakeStore, readIssue: fixture.readIssue, agent: fixture.agent, reference: 'acme-org/service-alpha#100' })
  record = fixture.intakeStore.getTakeover(fixture.parentRef)
  assert.equal(record.plan.items.find(item => item.number === 101).dependencyDetails[0].blockers.some(line => line.includes('产物文件不可用')), true)
  assert.deepEqual(record.plan.scope, scopeBefore)
  assert.deepEqual(record.plan.items.filter(item => item.included).map(item => item.key).sort(), includedBefore)
  assert.deepEqual(record.startIntent, startBefore)
  assert.equal(record.activity.at(-1).type, 'progress-query')
  assert.equal(record.activity.at(-1).recheck.checked, 2)
  fs.rmSync(root, { recursive: true, force: true })
})
