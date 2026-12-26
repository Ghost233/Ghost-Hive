import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseIssueReference, readGitHubIssue } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { analyzeIteration, businessChangeId, itemContentHash, renderCoordinatePlan } from '../plugin/dsh-ghost-hive/lib/coordinate.js'
import { evaluateArtifactSet, dependencyBlockersOf } from '../plugin/dsh-ghost-hive/lib/artifact-dependency.js'

const COORD = 'acme-org/hive-coord'
const KEY = reference => 'github.com/' + reference

function repo(workspaceId, fullName, ownerId) {
  const [owner, name] = fullName.split('/')
  return {
    workspaceId, workspacePath: `/repo/${name}`, repoName: name, displayName: name,
    remote: { name: 'origin', url: `https://github.com/${fullName}.git`, host: 'github.com', owner, repo: name },
    owner: { id: ownerId, role: 'repo-owner', displayName: `${name} 仓库负责人`, sessionId: null },
  }
}

function space() {
  return { id: 'space-1', name: '迭代协调空间', multiRepoMode: true, coordinationRepo: repo('ws-coord', COORD, 'owner-coord'), businessRepos: [] }
}

function issue(overrides = {}) {
  return {
    number: 1, title: '夹具工单', bodyExcerpt: '', bodyTruncated: false, state: 'OPEN',
    labels: [], url: 'https://github.com/acme-org/hive-coord/issues/1',
    blockedBy: [], blockedByTotal: 0, blockedByTruncated: false,
    subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false,
    ...overrides,
  }
}

function dep(reference) { return { ...parseIssueReference(reference), title: '前置' } }

function entry(reference, issueOverrides = {}) {
  const ref = parseIssueReference(reference)
  return { ref, repo: space().coordinationRepo, issue: issue({ number: ref.number, url: ref.url, ...issueOverrides }) }
}

function planOf(entries, options = {}) {
  return analyzeIteration({
    space: space(), entries,
    userReferenceKeys: entries.map(item => item.ref.key),
    currentSessionId: 'session-main',
    now: () => '2026-12-25T00:00:00.000Z',
    ...options,
  })
}

async function readIssue(reference, raw) {
  const ref = parseIssueReference(reference)
  const exec = async (file, args) => {
    if (args.includes('config')) return { code: 1, stdout: '' }
    if (args[0] === 'issue' && args[1] === 'view' && Number(args[2]) === ref.number) {
      return { code: 0, stdout: JSON.stringify(raw) }
    }
    return { code: 1, stdout: '' }
  }
  return readGitHubIssue({ exec, repoPath: '/repo', ref, env: {}, ghPath: 'gh' })
}

function rawIssue(reference, overrides = {}) {
  const ref = parseIssueReference(reference)
  return {
    number: ref.number, title: '夹具工单', body: '', state: 'OPEN', url: ref.url, labels: [],
    stateReason: null, closedByPullRequestsReferences: [], subIssues: { nodes: [] }, blockedBy: { nodes: [] },
    ...overrides,
  }
}

function fromRead(ref, issue) { return { ref: parseIssueReference(ref), repo: space().coordinationRepo, issue } }

test('explicit merge and interface-ready conditions only explain the plan; they neither start early nor add thresholds', () => {
  const baseline = planOf([
    entry(`${COORD}#101`, { blockedBy: [dep(`${COORD}#102`)] }),
    entry(`${COORD}#102`),
  ], { startRequested: true })
  const merge = planOf([
    entry(`${COORD}#101`, { blockedBy: [dep(`${COORD}#102`)], bodyExcerpt: '等待 #102 合入 main 后开始' }),
    entry(`${COORD}#102`),
  ], { startRequested: true })
  const iface = planOf([
    entry(`${COORD}#101`, { blockedBy: [dep(`${COORD}#102`)], bodyExcerpt: '待 #102 的接口 billing.api 就绪后即可开始' }),
    entry(`${COORD}#102`),
  ], { startRequested: true })

  for (const plan of [merge, iface]) {
    assert.deepEqual(plan.dispatch, baseline.dispatch)
    assert.deepEqual(plan.dependencies.edges, baseline.dependencies.edges)
    assert.equal(plan.dispatch.state, 'ready-for-dispatch')
    assert.deepEqual(plan.dispatch.blockedBy, [])
  }
  assert.deepEqual(merge.dependencyEvidence, {
    explicit: [{
      issueKey: KEY(`${COORD}#101`), dependencyKey: KEY(`${COORD}#102`), kind: 'merge', branch: 'main',
      source: 'explicit', origin: 'original-text', blocking: true, nativeBlockedBy: true,
      basis: '等待 #102 合入 main 后开始',
    }],
    inferred: [],
  })
  assert.deepEqual(iface.dependencyEvidence.explicit, [{
    issueKey: KEY(`${COORD}#101`), dependencyKey: KEY(`${COORD}#102`), kind: 'interface', interfaceName: 'billing.api',
    source: 'explicit', origin: 'original-text', blocking: true, nativeBlockedBy: true,
    basis: '待 #102 的接口 billing.api 就绪后即可开始',
  }])
  assert.deepEqual(iface.dependencyEvidence.inferred, [])
})

test('existing structured declarations are kept verbatim and plain mentions cannot override them', async () => {
  const read = await readIssue(`${COORD}#101`, rawIssue(`${COORD}#101`, {
    body: '等待 #102 合入 main 后开始；联调阶段另与 #103 交换样例',
    blockedBy: { nodes: [{ ...dep(`${COORD}#102`), state: 'OPEN' }] },
  }))
  assert.equal(read.dependencyConditions.length, 1)
  assert.equal(read.dependencyConditions[0].kind, 'merge')
  const declaredBefore = structuredClone(read.dependencyConditions)
  const requirementsBefore = structuredClone(read.artifactRequirements)
  const plan = planOf([fromRead(`${COORD}#101`, read), entry(`${COORD}#102`), entry(`${COORD}#103`)], { startRequested: true })

  assert.deepEqual(read.dependencyConditions, declaredBefore)
  assert.deepEqual(read.artifactRequirements, requirementsBefore)
  assert.equal(plan.dependencyEvidence.explicit.length, 1)
  assert.equal(plan.dependencyEvidence.explicit[0].origin, 'structured-condition')
  assert.equal(plan.dependencyEvidence.explicit[0].kind, 'merge')
  assert.equal(plan.dependencyEvidence.explicit[0].branch, 'main')
  assert.equal(plan.dependencyEvidence.explicit[0].basis, '等待 #102 合入 main 后开始')
  assert.deepEqual(plan.dependencyEvidence.inferred.map(item => [item.issueKey, item.dependencyKey]), [[KEY(`${COORD}#101`), KEY(`${COORD}#103`)]])
  assert.equal(plan.dependencyEvidence.inferred[0].basis, '联调阶段另与 #103 交换样例')
  const rendered = renderCoordinatePlan(plan)
  assert.match(rendered, /明示条件[^\n]*#101[^\n]*#102[^\n]*merge[^\n]*原文（既有结构化声明）/)
  assert.match(rendered, /等待 #102 合入 main 后开始/)
  assert.match(rendered, /推断依赖（不阻塞）/)
})

test('inferred plain references do not add edges, cycles, blockers or business requirements', () => {
  const plain = '联调阶段与 #101 互相提供样例'
  const target = entry(`${COORD}#103`, { labels: ['business-change'], bodyExcerpt: plain })
  const entry101 = entry(`${COORD}#101`, {
    blockedBy: [dep(`${COORD}#102`)],
    bodyExcerpt: [
      '等待 #102 合入 main 后开始。',
      '联调阶段与 #103 互相提供样例。',
      '无需等待 #104 接口 billing.api 就绪。',
      '```',
      '等待 #105 合入 main 后开始',
      '```',
    ].join('\n'),
  })
  const confirmed = businessChangeId(target.ref.key, 1, itemContentHash(target.issue))
  const plan = planOf([entry101, entry(`${COORD}#102`, { bodyExcerpt: plain }), target], { startRequested: true, confirmedBusinessChangeIds: [confirmed] })

  assert.deepEqual(plan.dependencies.edges, [{ from: KEY(`${COORD}#102`), to: KEY(`${COORD}#101`), kind: 'blocked-by' }])
  assert.deepEqual(plan.dependencies.cycles, [])
  assert.equal(plan.dispatch.state, 'ready-for-dispatch')
  assert.deepEqual(plan.dispatch.blockedBy, [])
  assert.deepEqual(plan.businessChanges.map(change => change.issueKey), [KEY(`${COORD}#103`)])
  assert.deepEqual(plan.dependencyEvidence.explicit.map(item => [item.issueKey, item.dependencyKey, item.kind]), [
    [KEY(`${COORD}#101`), KEY(`${COORD}#102`), 'merge'],
  ])
  assert.deepEqual(plan.dependencyEvidence.inferred.map(item => [item.issueKey, item.dependencyKey]).sort(), [
    [KEY(`${COORD}#101`), KEY(`${COORD}#103`)],
    [KEY(`${COORD}#102`), KEY(`${COORD}#101`)],
    [KEY(`${COORD}#103`), KEY(`${COORD}#101`)],
  ].sort())
  for (const item of plan.dependencyEvidence.inferred) {
    assert.equal(item.source, 'inferred')
    assert.equal(item.kind, 'reference')
    assert.equal(item.blocking, false)
    assert.match(item.basis, /联调阶段与 #101 互相提供样例|联调阶段与 #103 互相提供样例/)
  }
  const items = new Map(plan.items.map(item => [item.key, item]))
  assert.deepEqual(items.get(KEY(`${COORD}#102`)).dependencies, [])
  assert.deepEqual(items.get(KEY(`${COORD}#103`)).dependencies, [])
  assert.deepEqual(items.get(KEY(`${COORD}#103`)).declarations.businessChanges, ['工单标签声明业务变更'])
  const rendered = renderCoordinatePlan(plan)
  assert.match(rendered, /明示条件.*#101.*#102.*merge.*原文.*等待 #102 合入 main 后开始/)
  assert.match(rendered, /推断依赖（不阻塞）.*#101.*#103.*正文普通引用.*联调阶段与 #103 互相提供样例/)
  assert.doesNotMatch(rendered, /#104|#105/)
})

test('native blocking, interface-ready, pinned version, merge and plain reference each record their own basis without dedicated fields', () => {
  const cases = [
    { n: 111, overrides: { blockedBy: [dep(`${COORD}#90`)] }, expected: { evidence: 'explicit', origin: 'native-block', kind: 'completion' } },
    { n: 112, overrides: { blockedBy: [dep(`${COORD}#90`)], bodyExcerpt: '待 #90 的接口 billing.api 就绪后即可开始' }, expected: { evidence: 'explicit', origin: 'original-text', kind: 'interface', interfaceName: 'billing.api' } },
    { n: 113, overrides: { blockedBy: [dep(`${COORD}#90`)], bodyExcerpt: '要求 #90 的版本不低于 2.3.1 后开始' }, expected: { evidence: 'explicit', origin: 'original-text', kind: 'version', version: '2.3.1', operator: 'gte' } },
    { n: 114, overrides: { blockedBy: [dep(`${COORD}#90`)], bodyExcerpt: '等待 #90 合入 release/v2 后开始' }, expected: { evidence: 'explicit', origin: 'original-text', kind: 'merge', branch: 'release/v2' } },
    { n: 115, overrides: { bodyExcerpt: '联调阶段会用到 #90 的样例' }, expected: { evidence: 'inferred', kind: 'reference' } },
  ]
  for (const { n, overrides, expected } of cases) {
    const plan = planOf([entry(`${COORD}#${n}`, overrides)], { startRequested: true })
    const bucket = plan.dependencyEvidence[expected.evidence]
    assert.equal(bucket.length, 1, `#${n} should have one ${expected.evidence} record`)
    const evidence = bucket[0]
    const item = plan.items.find(value => value.number === n)
    assert.equal(evidence.issueKey, KEY(`${COORD}#${n}`))
    assert.equal(evidence.dependencyKey, KEY(`${COORD}#90`))
    assert.equal(evidence.kind, expected.kind)
    for (const field of ['origin', 'interfaceName', 'version', 'operator', 'branch']) {
      if (expected[field] !== undefined) assert.equal(evidence[field], expected[field], `#${n} ${field}`)
    }
    if (expected.evidence === 'explicit') {
      assert.equal(evidence.source, 'explicit')
      assert.equal(evidence.blocking, true)
      assert.equal(evidence.nativeBlockedBy, true)
      assert.ok(evidence.basis.startsWith(overrides.bodyExcerpt ?? 'GitHub 原生 blockedBy'))
      assert.deepEqual(plan.dependencyEvidence.inferred, [])
      assert.deepEqual(item.dependencies, [KEY(`${COORD}#90`)])
      const rendered = renderCoordinatePlan(plan)
      assert.match(rendered, /明示条件/)
      assert.doesNotMatch(rendered, /推断依赖/)
      if (expected.origin === 'native-block') assert.match(rendered, /GitHub 原生阻塞/)
      else assert.match(rendered, /原文/)
    } else {
      assert.equal(evidence.source, 'inferred')
      assert.equal(evidence.blocking, false)
      assert.equal(evidence.basis, overrides.bodyExcerpt)
      assert.deepEqual(plan.dependencyEvidence.explicit, [])
      assert.deepEqual(item.dependencies, [])
      assert.equal(plan.dispatch.state, 'ready-for-dispatch')
      const rendered = renderCoordinatePlan(plan)
      assert.match(rendered, /推断依赖（不阻塞）.*正文普通引用.*联调阶段会用到 #90 的样例/)
    }
  }

  const truncated = planOf([entry(`${COORD}#116`, {
    bodyExcerpt: '正文片段到此处已截断',
    related: { explicit: [], plain: [dep(`${COORD}#91`)] },
  })], { startRequested: true })
  assert.deepEqual(truncated.dependencyEvidence.inferred.map(item => [item.dependencyKey, item.blocking, item.basis]), [
    [KEY(`${COORD}#91`), false, '原单正文普通引用（正文片段未提供原文）'],
  ])
  assert.deepEqual(truncated.dependencyEvidence.explicit, [])
})

test('real Hive-Requires parsing keeps every native artifact condition and never echoes an inferred completion', async () => {
  const body = [
    'Hive-Requires: acme-org/hive-coord#102 hive-contract@1.2.0#planReadiness, acme-org/hive-coord#102 hive-schema@2.0.0',
  ].join('\n')
  const read = await readIssue(`${COORD}#101`, rawIssue(`${COORD}#101`, {
    body,
    blockedBy: { nodes: [{ ...dep(`${COORD}#102`), state: 'OPEN' }] },
  }))
  assert.deepEqual(read.artifactRequirements, [
    { dependencyKey: KEY(`${COORD}#102`), name: 'hive-contract', version: '1.2.0', export: 'planReadiness', error: null },
    { dependencyKey: KEY(`${COORD}#102`), name: 'hive-schema', version: '2.0.0', export: null, error: null },
  ])
  assert.deepEqual(read.dependencyConditions, [])
  const baseline = planOf([entry(`${COORD}#101`, { blockedBy: [dep(`${COORD}#102`)] }), entry(`${COORD}#102`)], { startRequested: true })
  const plan = planOf([fromRead(`${COORD}#101`, read), entry(`${COORD}#102`)], { startRequested: true })

  assert.deepEqual(plan.dispatch, baseline.dispatch)
  assert.deepEqual(plan.dependencies.edges, baseline.dependencies.edges)
  assert.deepEqual(plan.dependencyEvidence.inferred, [])
  assert.deepEqual(plan.dependencyEvidence.explicit, [
    {
      issueKey: KEY(`${COORD}#101`), dependencyKey: KEY(`${COORD}#102`), kind: 'requirement',
      source: 'explicit', origin: 'hive-requires', blocking: true, nativeBlockedBy: true, status: 'declared',
      basis: 'Hive-Requires', name: 'hive-contract', version: '1.2.0', export: 'planReadiness',
    },
    {
      issueKey: KEY(`${COORD}#101`), dependencyKey: KEY(`${COORD}#102`), kind: 'requirement',
      source: 'explicit', origin: 'hive-requires', blocking: true, nativeBlockedBy: true, status: 'declared',
      basis: 'Hive-Requires', name: 'hive-schema', version: '2.0.0', export: null,
    },
  ])
  const rendered = renderCoordinatePlan(plan)
  assert.equal((rendered.match(/明示条件/g) ?? []).length, 2)
  assert.match(rendered, /产物 hive-contract；版本 1\.2\.0；导出 planReadiness/)
  assert.match(rendered, /产物 hive-schema；版本 2\.0\.0；导出（未声明）/)
  assert.doesNotMatch(rendered, /completion|推断依赖/)
})

test('real malformed and non-native Hive-Requires stay visible as structured issues without adding edges or fallback completion', async () => {
  const body = [
    'Hive-Requires: acme-org/hive-coord#102 hive-contract@1.2.0#planReadiness, acme-org/hive-coord#103 hive-schema@2.0.0, acme-org/hive-coord#102 bad, not-a-reference artifact@1.0.0, acme-org/hive-coord#102 artifact@not-a-version, acme-org/hive-coord#102',
  ].join('\n')
  const read = await readIssue(`${COORD}#101`, rawIssue(`${COORD}#101`, {
    body,
    blockedBy: { nodes: [{ ...dep(`${COORD}#102`), state: 'OPEN' }] },
  }))
  assert.equal(read.artifactRequirements.length, 6)
  const plan = planOf([fromRead(`${COORD}#101`, read), entry(`${COORD}#102`), entry(`${COORD}#103`)], { startRequested: true })

  assert.deepEqual(plan.dependencies.edges, [{ from: KEY(`${COORD}#102`), to: KEY(`${COORD}#101`), kind: 'blocked-by' }])
  assert.deepEqual(plan.dependencyEvidence.inferred, [])
  assert.equal(plan.dependencyEvidence.explicit.length, 6)
  assert.equal(plan.dependencyEvidence.explicit.some(item => item.kind === 'completion'), false)
  const [native, nonNative, badArtifact, badReference, badVersion, missingArtifact] = plan.dependencyEvidence.explicit
  assert.deepEqual([native.kind, native.origin, native.status, native.blocking, native.nativeBlockedBy], ['requirement', 'hive-requires', 'declared', true, true])
  assert.deepEqual([nonNative.dependencyKey, nonNative.name, nonNative.version, nonNative.status, nonNative.blocking, nonNative.nativeBlockedBy], [KEY(`${COORD}#103`), 'hive-schema', '2.0.0', 'non-native', false, false])
  assert.equal(nonNative.error, undefined)
  assert.deepEqual([badArtifact.dependencyKey, badArtifact.name, badArtifact.version, badArtifact.status, badArtifact.blocking], [KEY(`${COORD}#102`), null, null, 'invalid', false])
  assert.match(badArtifact.error, /产物需为 name@version/)
  assert.deepEqual([badReference.dependencyKey, badReference.name, badReference.status, badReference.nativeBlockedBy], [null, 'artifact', 'invalid', false])
  assert.match(badReference.error, /前置引用需为 owner\/repo#N/)
  assert.deepEqual([badVersion.name, badVersion.version, badVersion.status], ['artifact', 'not-a-version', 'invalid'])
  assert.match(badVersion.error, /版本格式无效/)
  assert.match(missingArtifact.error, /产物需为 name@version/)
  const rendered = renderCoordinatePlan(plan)
  assert.match(rendered, /hive-contract；版本 1\.2\.0；导出 planReadiness/)
  assert.match(rendered, /hive-schema；版本 2\.0\.0/)
  assert.match(rendered, /非原生关系，不建依赖边/)
  assert.match(rendered, /格式无效：产物需为 name@version/)
  assert.match(rendered, /格式无效：前置引用需为 owner\/repo#N/)
  assert.match(rendered, /格式无效：版本格式无效/)
  assert.match(rendered, /\(未指明前置\)/)
})

test('real metadata parsing, plan evidence and artifact evaluation agree for satisfied, closed-required and mismatched requirements', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-coordinate-evidence-'))
  try {
    const upstreamRef = `${COORD}#102`
    const upstreamTitle = '上游契约'
    const upstreamBody = ['## 交付', '- 提供 planReadiness'].join('\n')
    const contractFile = path.join(root, 'contracts/hive.json')
    fs.mkdirSync(path.dirname(contractFile), { recursive: true })
    const upstreamSeed = await readIssue(upstreamRef, rawIssue(upstreamRef, { title: upstreamTitle, body: upstreamBody }))
    const manifest = {
      name: 'hive-contract', version: '1.3.0', exports: ['planReadiness'],
      sourceContentDigest: upstreamSeed.contentDigest,
    }
    fs.writeFileSync(contractFile, JSON.stringify(manifest))
    const digest = crypto.createHash('sha256').update(fs.readFileSync(contractFile)).digest('hex')
    const upstreamRead = await readIssue(upstreamRef, rawIssue(upstreamRef, {
      title: upstreamTitle,
      body: [upstreamBody, `Hive-Artifact: name=hive-contract path=contracts/hive.json digest=sha256:${digest}`].join('\n'),
      state: 'OPEN',
    }))
    const upstreamEntry = fromRead(upstreamRef, upstreamRead)
    const evaluate = (downstreamRead) => {
      const issue = { ...upstreamRead, key: parseIssueReference(upstreamRef).key, repoKey: parseIssueReference(upstreamRef).repoKey }
      return evaluateArtifactSet({
        dependencies: [{ issue, repoPath: root }],
        requirements: downstreamRead.artifactRequirements,
        conditions: downstreamRead.dependencyConditions,
        now: new Date('2026-12-25T00:00:00Z'),
      })
    }
    const readDownstream = async body => readIssue(`${COORD}#101`, rawIssue(`${COORD}#101`, {
      body,
      blockedBy: { nodes: [{ ...dep(upstreamRef), state: 'OPEN' }] },
    }))

    const readyRead = await readDownstream('Hive-Requires: acme-org/hive-coord#102 hive-contract@1.2.0#planReadiness')
    assert.deepEqual(readyRead.dependencyConditions, [])
    assert.equal((await readDownstream('等待 #102 完成后开始')).dependencyConditions[0].inferred, false)
    const readyPlan = planOf([fromRead(`${COORD}#101`, readyRead), upstreamEntry], { startRequested: true })
    assert.deepEqual(readyPlan.dependencyEvidence.explicit.map(item => [item.kind, item.status, item.origin]), [['requirement', 'declared', 'hive-requires']])
    assert.equal(readyPlan.dependencyEvidence.inferred.length, 0)
    const ready = evaluate(readyRead)
    assert.equal(ready.details[0].status, 'ready')
    assert.deepEqual(dependencyBlockersOf(ready), [])
    assert.deepEqual(ready.details[0].requirements, [{ name: 'hive-contract', version: '1.2.0', export: 'planReadiness' }])
    assert.equal(ready.details[0].artifacts[0].exportVerified, true)
    const readyRendered = renderCoordinatePlan(readyPlan)
    assert.match(readyRendered, /产物 hive-contract；版本 1\.2\.0；导出 planReadiness/)
    assert.doesNotMatch(readyRendered, /completion|推断依赖/)

    const closeRequiredRead = await readDownstream('Hive-Requires: acme-org/hive-coord#102 hive-contract@1.2.0#planReadiness\n等待 #102 完成后开始')
    assert.deepEqual(closeRequiredRead.dependencyConditions.map(item => [item.kind, item.inferred]), [['completion', false]])
    const closePlan = planOf([fromRead(`${COORD}#101`, closeRequiredRead), upstreamEntry], { startRequested: true })
    assert.deepEqual(closePlan.dependencyEvidence.explicit.map(item => [item.kind, item.origin]), [['requirement', 'hive-requires'], ['completion', 'structured-condition']])
    const closeRequired = evaluate(closeRequiredRead)
    assert.equal(closeRequired.details[0].status, 'waiting')
    assert.ok(dependencyBlockersOf(closeRequired).some(line => /未完成/.test(line)))
    assert.deepEqual(closeRequired.details[0].conditions.map(item => item.kind), ['requirement', 'completion'])
    assert.match(renderCoordinatePlan(closePlan), /等待 #102 完成后开始/)

    for (const [artifact, blockerPattern] of [
      ['hive-contract@9.0.0#planReadiness', /版本不足/],
      ['hive-contract@1.2.0#missingExport', /未提供所需接口 missingExport/],
    ]) {
      const mismatchRead = await readDownstream(`Hive-Requires: acme-org/hive-coord#102 ${artifact}`)
      assert.deepEqual(mismatchRead.dependencyConditions, [])
      const mismatchPlan = planOf([fromRead(`${COORD}#101`, mismatchRead), upstreamEntry], { startRequested: true })
      assert.deepEqual(mismatchPlan.dependencyEvidence.explicit.map(item => [item.kind, item.status]), [['requirement', 'declared']])
      const mismatch = evaluate(mismatchRead)
      assert.equal(mismatch.details[0].status, 'waiting')
      assert.ok(dependencyBlockersOf(mismatch).some(line => blockerPattern.test(line)), artifact)
      assert.deepEqual(mismatch.details[0].conditions.map(item => item.kind), ['requirement'])
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
