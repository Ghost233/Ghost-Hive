import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeManagerInstruction, parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { analyzePlanInstruction, executeCoordinateIteration } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'

const EDGE = 'Example-Labs/sample-cf-edge'
const GO = 'Example-Labs/Sample-Backend-Go'
const key = ref => parseIssueReference(ref).key

test('analyzeManagerInstruction parses single, multi, and ordered natural language commands', () => {
  const single = analyzeManagerInstruction(`让 Hive 仓库负责人接管 ${EDGE}#24 并开工。`)
  assert.deepEqual(single, {
    references: [parseIssueReference(`${EDGE}#24`)],
    ordered: false,
    startRequested: true,
  })

  const ordered = analyzeManagerInstruction(`让 Hive 对应仓库负责人按顺序接管并开工 ${EDGE}#24 和 ${GO}#531。`)
  assert.deepEqual(ordered, {
    references: [parseIssueReference(`${EDGE}#24`), parseIssueReference(`${GO}#531`)],
    ordered: true,
    startRequested: true,
  })

  const seq = analyzeManagerInstruction('先做 x/y#24，完成后再做 x/z#531')
  assert.deepEqual(seq, {
    references: [parseIssueReference('x/y#24'), parseIssueReference('x/z#531')],
    ordered: true,
    startRequested: true,
  })

  // Preserves stated order rather than sorting alphabetically.
  const reverseOrder = analyzeManagerInstruction(`按顺序接管并开工 ${GO}#531 和 ${EDGE}#24`)
  assert.deepEqual(reverseOrder.references.map(r => r.key), [key(`${GO}#531`), key(`${EDGE}#24`)])
  assert.equal(reverseOrder.ordered, true)
  assert.equal(reverseOrder.startRequested, true)

  // Deduplicates repeated references preserving first occurrence.
  const dup = analyzeManagerInstruction(`先做 ${EDGE}#24，完成后再做 ${GO}#531，最后再看 ${EDGE}#24`)
  assert.deepEqual(dup.references.map(r => r.key), [key(`${EDGE}#24`), key(`${GO}#531`)])

  // Respects '分别' (not falsely matched as negation '别').
  const resp = analyzeManagerInstruction(`让各仓库负责人分别接管 ${EDGE}#24 和 ${GO}#531 并开工`)
  assert.deepEqual(resp.references.map(r => r.key), [key(`${EDGE}#24`), key(`${GO}#531`)])
  assert.equal(resp.ordered, false)
  assert.equal(resp.startRequested, true)

  // Takeover without start, or with explicit start negation, keeps startRequested false.
  const noStart = analyzeManagerInstruction(`让 Hive 仓库负责人接管 ${EDGE}#24`)
  assert.equal(noStart.startRequested, false)
  assert.equal(noStart.ordered, false)
  const negatedStart = analyzeManagerInstruction(`让 Hive 仓库负责人接管 ${EDGE}#24，先别开工。`)
  assert.deepEqual(negatedStart.references.map(r => r.key), [key(`${EDGE}#24`)])
  assert.equal(negatedStart.startRequested, false)
  const negatedStartExec = analyzeManagerInstruction(`让 Hive 仓库负责人接管 ${EDGE}#24，不要启动执行。`)
  assert.equal(negatedStartExec.startRequested, false)
  const onlyTakeover = analyzeManagerInstruction(`让 Hive 仓库负责人接管 ${EDGE}#24，只接管不开工。`)
  assert.equal(onlyTakeover.startRequested, false)

  // URL and github.com/owner/repo#N forms.
  const urlForm = analyzeManagerInstruction('让 Hive 仓库负责人接管 https://github.com/x/y/issues/24 并开工')
  assert.deepEqual(urlForm.references.map(r => r.key), ['github.com/x/y#24'])
  const hostedForm = analyzeManagerInstruction('让 Hive 仓库负责人接管 github.com/x/y#24 并开工')
  assert.deepEqual(hostedForm.references.map(r => r.key), ['github.com/x/y#24'])

  // Plain single-issue #19 takeover stays outside analyzeManagerInstruction.
  assert.equal(analyzeManagerInstruction('接管 x/y#24 并开工'), null)
  // Multi-issue direct takeover is supported.
  const multiDirect = analyzeManagerInstruction('接管 x/y#24 和 x/z#531 并开工')
  assert.deepEqual(multiDirect.references.map(r => r.key), ['github.com/x/y#24', 'github.com/x/z#531'])
  assert.equal(multiDirect.ordered, false)
  assert.equal(multiDirect.startRequested, true)
})

test('analyzeManagerInstruction resolves short repo #N uniquely from boundRepos and fails closed otherwise', () => {
  const bound = [EDGE, GO]
  const resolved = analyzeManagerInstruction('先做 sample-cf-edge #24，完成后再做 Sample-Backend-Go #531', bound)
  assert.deepEqual(resolved, {
    references: [parseIssueReference(`${EDGE}#24`), parseIssueReference(`${GO}#531`)],
    ordered: true,
    startRequested: true,
  })
  const noSpace = analyzeManagerInstruction('让 Hive 仓库负责人接管 sample-cf-edge#24 并开工', [`github.com/${EDGE}`])
  assert.deepEqual(noSpace.references.map(r => r.key), [key(`${EDGE}#24`)])

  // Unbound / empty boundRepos / ambiguous short name / bare #N / malformed refs all return null.
  assert.equal(analyzeManagerInstruction('让 Hive 仓库负责人接管 sample-cf-edge #24 并开工'), null)
  assert.equal(analyzeManagerInstruction('让 Hive 仓库负责人接管 unknown-repo #24 并开工', bound), null)
  assert.equal(analyzeManagerInstruction('让 Hive 仓库负责人接管 api #24 并开工', ['org-a/api', 'org-b/api']), null)
  assert.equal(analyzeManagerInstruction('让 Hive 仓库负责人接管 sample-cf-edge #24 和 #25 并开工', bound), null)
  assert.equal(analyzeManagerInstruction(`让 Hive 仓库负责人接管 ${EDGE}#0 并开工`, bound), null)
  assert.equal(analyzeManagerInstruction('让 Hive 仓库负责人接管 a/b/c#24 并开工', bound), null)
  assert.equal(analyzeManagerInstruction('让 Hive 仓库负责人接管 https://gitlab.com/a/b/issues/24 并开工', bound), null)
  assert.equal(analyzeManagerInstruction('让 Hive 仓库负责人接管 http://github.com/a/b/issues/24 并开工', bound), null)

  // Mixed full + short ref resolves cleanly when unique.
  const mixed = analyzeManagerInstruction(`让 Hive 对应仓库负责人按顺序接管并开工 ${EDGE}#24 和 Sample-Backend-Go #531`, bound)
  assert.deepEqual(mixed.references.map(r => r.key), [key(`${EDGE}#24`), key(`${GO}#531`)])
})

test('analyzeManagerInstruction rejects quotes, discussions, questions, negations, conditionals and scope conflicts', () => {
  const rejected = [
    '',
    '   ',
    `${EDGE}#24 和 ${GO}#531`,
    `看看 ${EDGE}#24`,
    `总结一下 ${EDGE}#24 和 ${GO}#531`,
    `“让 Hive 仓库负责人接管 ${EDGE}#24 并开工。”`,
    `"让 Hive 仓库负责人接管 ${EDGE}#24 并开工。"`,
    `「让 Hive 仓库负责人接管 ${EDGE}#24 并开工。」`,
    `> 让 Hive 仓库负责人接管 ${EDGE}#24 并开工。`,
    `\`\`\`\n让 Hive 仓库负责人接管 ${EDGE}#24 并开工\n\`\`\``,
    `引用：让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `他说让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `听说让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `文档里写着让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `比如先做 x/y#24，完成后再做 x/z#531`,
    `我打算让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `讨论一下让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `让 Hive 仓库负责人接管 ${EDGE}#24 并开工？`,
    `让 Hive 仓库负责人接管 ${EDGE}#24 并开工吗`,
    `要不要让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `能不能让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `你觉得让 Hive 仓库负责人接管 ${EDGE}#24 怎么样`,
    `不要让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `让 Hive 仓库负责人不要接管 ${EDGE}#24`,
    `别让 Hive 仓库负责人接管 ${EDGE}#24`,
    `不需要让 Hive 仓库负责人接管 ${EDGE}#24`,
    '先做 x/y#24，不要做 x/z#531',
    `让 Hive 仓库负责人接管 ${EDGE}#24 并开工，不要交接`,
    `如果测试通过，让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `等下周再接管 ${EDGE}#24`,
    `等测试通过再做 ${EDGE}#24`,
    `稍后让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `完成后再做 ${GO}#531`,
    `让 Hive 对应仓库负责人按顺序并行接管并开工 ${EDGE}#24 和 ${GO}#531`,
    `让 Hive 仓库负责人接管 ${EDGE}#24 和 ${GO}#531，排除 ${GO}#531`,
    `让 Hive 仓库负责人接管 ${EDGE}#24，跳过 ${GO}#531`,
    `让 Hive 仓库负责人接管 ${EDGE}#24，取消 ${GO}#531`,
    `让 Hive 仓库负责人只接管主单 ${EDGE}#24`,
    `让 Hive 仓库负责人只接管 ${EDGE}#24 和 ${GO}#531`,
    `让 Hive 仓库负责人接管 ${EDGE}#24，不要碰 ${GO}#531`,
  ]
  for (const text of rejected) {
    assert.equal(analyzeManagerInstruction(text, [EDGE, GO]), null, `expected null for: ${text}`)
  }
})

test('analyzePlanInstruction integrates manager authorization and handoff while preserving safety boundaries', () => {
  const single = analyzePlanInstruction(`让 Hive 仓库负责人接管 ${EDGE}#24 并开工。`)
  assert.deepEqual(single.references.map(r => r.key), [key(`${EDGE}#24`)])
  assert.equal(single.ordered, false)
  assert.equal(single.startRequested, true)
  assert.equal(single.handoffRequested, true)
  assert.deepEqual(single.confirmedBusinessChangeIds, [])

  const ordered = analyzePlanInstruction(`让 Hive 对应仓库负责人按顺序接管并开工 ${EDGE}#24 和 ${GO}#531。`)
  assert.deepEqual(ordered.references.map(r => r.key), [key(`${EDGE}#24`), key(`${GO}#531`)])
  assert.equal(ordered.ordered, true)
  assert.equal(ordered.startRequested, true)
  assert.equal(ordered.handoffRequested, true)

  const seq = analyzePlanInstruction('先做 x/y#24，完成后再做 x/z#531')
  assert.deepEqual(seq.references.map(r => r.key), ['github.com/x/y#24', 'github.com/x/z#531'])
  assert.equal(seq.ordered, true)
  assert.equal(seq.startRequested, true)
  assert.equal(seq.handoffRequested, true)

  // Business-change confirmations remain blocked when ambient sequencing markers like '再' appear.
  const bc = 'bc:github.com/x/y#24:1:aaaaaaaa'
  const seqWithConfirm = analyzePlanInstruction(`先做 x/y#24，完成后再做 x/z#531，确认业务变更 ${bc}`)
  assert.deepEqual(seqWithConfirm.confirmedBusinessChangeIds, [])
  assert.equal(seqWithConfirm.handoffRequested, true)

  // '分别' is not treated as negation for manager handoff.
  const resp = analyzePlanInstruction(`让各仓库负责人分别接管 ${EDGE}#24 和 ${GO}#531 并开工`)
  assert.equal(resp.handoffRequested, true)

  // Negated start still blocks handoff and start.
  const noStart = analyzePlanInstruction(`让 Hive 仓库负责人接管 ${EDGE}#24，先别开工。`)
  assert.deepEqual(noStart.references.map(r => r.key), [key(`${EDGE}#24`)])
  assert.equal(noStart.startRequested, false)
  assert.equal(noStart.handoffRequested, false)

  // Short repo refs resolve via second boundRepos parameter.
  const shortPlan = analyzePlanInstruction('先做 sample-cf-edge #24，完成后再做 Sample-Backend-Go #531', [EDGE, GO])
  assert.deepEqual(shortPlan.references.map(r => r.key), [key(`${EDGE}#24`), key(`${GO}#531`)])
  assert.equal(shortPlan.ordered, true)
  assert.equal(shortPlan.handoffRequested, true)

  // Existing single-issue #19 direct takeover keeps handoffRequested false.
  const legacy = analyzePlanInstruction('接管 x/y#24 并开工')
  assert.deepEqual(legacy.references.map(r => r.key), ['github.com/x/y#24'])
  assert.equal(legacy.startRequested, true)
  assert.equal(legacy.handoffRequested, false)
  assert.equal(legacy.ordered, false)

  // Quotes, questions, negations, conditionals grant nothing.
  for (const bad of [
    `“让 Hive 仓库负责人接管 ${EDGE}#24 并开工。”`,
    `要不要让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `不要让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
    `如果测试通过，让 Hive 仓库负责人接管 ${EDGE}#24 并开工`,
  ]) {
    const res = analyzePlanInstruction(bad, [EDGE, GO])
    assert.deepEqual(res.references, [], bad)
    assert.equal(res.startRequested, false, bad)
    assert.equal(res.handoffRequested, false, bad)
  }
})

test('executeCoordinateIteration passes space boundRepos to resolve short repo refs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-mgr-intent-'))
  try {
    const wsCoord = path.join(root, 'coord')
    fs.mkdirSync(wsCoord, { recursive: true })
    const space = {
      id: 'space-mgr-intent',
      name: 'MgrIntent',
      multiRepoMode: false,
      repo: {
        workspaceId: 'ws-edge',
        workspacePath: wsCoord,
        displayName: 'sample-cf-edge',
        repoName: 'sample-cf-edge',
        owner: { id: 'owner-edge', role: 'repo-owner', displayName: 'edge owner', sessionId: null },
        remote: { host: 'github.com', owner: 'Example-Labs', repo: 'sample-cf-edge', url: 'https://github.com/Example-Labs/sample-cf-edge' },
      },
    }
    const agent = {
      session: {
        id: 'session-main',
        header: { workspaceId: 'ws-edge', cwd: wsCoord, kind: 'main' },
        readEvents: async () => [
          { seq: 1, type: 'turn/start', data: { turn: 1 } },
          { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '让 Hive 仓库负责人接管 sample-cf-edge #24 并开工。' }] } },
        ],
      },
      model: { current: () => 'test-model' },
    }
    const consultCalls = []
    const result = await executeCoordinateIteration({
      listSpaces: () => [space],
      workspaceRegistry: { get: id => (id === 'ws-edge' ? { id: 'ws-edge', path: wsCoord, sessionIds: ['session-main'] } : null) },
      agent,
      spaceId: space.id,
      references: [`${EDGE}#24`],
      consult: {
        submitConsultation: async payload => {
          consultCalls.push(payload)
          return { delivered: true, ownerSessionId: 'session-owner-edge' }
        },
      },
      readIssue: async ({ ref }) => ({
        number: ref.number, key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, url: ref.url,
        title: 'Test edge issue', state: 'OPEN', body: '', labels: [], subIssues: [], blockedBy: [],
      }),
    })
    assert.deepEqual(result.userInstruction.references.map(r => r.key), [key(`${EDGE}#24`)])
    assert.equal(result.userInstruction.startRequested, true)
    assert.equal(result.userInstruction.handoffRequested, true)
    assert.equal(result.plan.authorization.mode, 'user-direct-instruction')
    assert.equal(result.plan.dispatch.started, true)
    assert.equal(consultCalls.length, 1)
    assert.equal(result.deliveries.length, 1)
    assert.equal(result.deliveries[0].delivered, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
