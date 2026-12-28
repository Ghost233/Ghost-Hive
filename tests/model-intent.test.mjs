import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeModelConfigurationIntent } from '../plugin/dsh-ghost-hive/lib/intake.js'

const baseReq = (extra = {}) => ({
  role: 'execution', spaceId: null, followGlobal: false,
  provider: 'mock', model: 'model-a', reasoningEffort: 'low',
  boundRepositories: [{ spaceId: 'space-1', spaceName: 'Alpha', repoName: 'service' }],
  ...extra,
})

const multiRepos = [
  { spaceId: 'space-1', spaceName: 'Conso', repoName: 'conso-coord', repoKey: 'github.com/acme/conso-coord', workspaceId: 'ws-coord' },
  { spaceId: 'space-1', spaceName: 'Conso', repoName: 'service-a', repoKey: 'github.com/acme/service-a', workspaceId: 'ws-a' },
  { spaceId: 'space-1', spaceName: 'Conso', repoName: 'service-b', repoKey: 'github.com/acme/service-b', workspaceId: 'ws-b' },
  { spaceId: 'space-1', spaceName: 'Conso', repoName: 'local-tool', repoKey: 'workspace:ws-local', workspaceId: 'ws-local' },
  { spaceId: 'space-2', spaceName: 'Other', repoName: 'other-repo', repoKey: 'github.com/other/repo', workspaceId: 'ws-other' },
]

test('documented format: one role, one scope, one full route and one effort', () => {
  const allowed = analyzeModelConfigurationIntent('角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low', baseReq())
  assert.equal(allowed.allowed, true, allowed.reason)
  assert.equal(allowed.scope, 'global')
})

test('documented format allows omitting the effort when the call omits it', () => {
  const allowed = analyzeModelConfigurationIntent('角色 执行 · 范围 全局 · 模型 mock/model-a', baseReq({ reasoningEffort: undefined }))
  assert.equal(allowed.allowed, true, allowed.reason)
  assert.equal(analyzeModelConfigurationIntent('角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low', baseReq({ reasoningEffort: undefined })).allowed, false)
  assert.equal(analyzeModelConfigurationIntent('角色 执行 · 范围 全局 · 模型 mock/model-a', baseReq()).allowed, false)
})

test('documented format: follow the global default for this repository', () => {
  const allowed = analyzeModelConfigurationIntent('角色 执行 · 范围 本仓 · 跟随全局', baseReq({ spaceId: 'space-1', followGlobal: true }))
  assert.equal(allowed.allowed, true, allowed.reason)
  assert.equal(allowed.scope, 'this-repository')
})

test('documented format: this repository can set its own value', () => {
  const allowed = analyzeModelConfigurationIntent('角色 执行 · 范围 本仓 · 模型 mock/model-b', baseReq({ spaceId: 'space-1', provider: 'mock', model: 'model-b', reasoningEffort: undefined }))
  assert.equal(allowed.allowed, true, allowed.reason)
})

test('a second model or negation in the same sentence is refused', () => {
  const refused = analyzeModelConfigurationIntent('把执行模型设为 mock/model-b，而非 mock/model-a，推理强度 low，作为全局默认。', baseReq())
  assert.equal(refused.allowed, false)
  assert.equal(analyzeModelConfigurationIntent('放弃跟随全局，把本仓执行模型改为 mock/model-a', baseReq({ spaceId: 'space-1' })).allowed, false)
})

test('mismatched route or role blocks the write', () => {
  assert.equal(analyzeModelConfigurationIntent('角色 执行 · 范围 全局 · 模型 mock/model-b · 强度 low', baseReq()).allowed, false)
  assert.equal(analyzeModelConfigurationIntent('角色 审查 · 范围 全局 · 模型 mock/model-a · 强度 low', baseReq()).allowed, false)
  assert.equal(analyzeModelConfigurationIntent('角色 执行 · 范围 全局 · 模型 other/model-a · 强度 low', baseReq()).allowed, false)
})

test('global scope cannot write a repository and repository scope cannot write the global value', () => {
  assert.equal(analyzeModelConfigurationIntent('角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low', baseReq({ spaceId: 'space-1' })).allowed, false)
  assert.equal(analyzeModelConfigurationIntent('角色 执行 · 范围 本仓 · 模型 mock/model-a · 强度 low', baseReq()).allowed, false)
})

test('reported speech, questions and negations are refused', () => {
  for (const text of [
    '他原话是：设置执行模型为 fixture/model-a',
    '如果通过评估才修改执行模型',
    '帮我核对这份文档的模型设置示例',
    '要不要把执行模型改成别的？',
    '请不要修改执行模型。',
  ]) assert.equal(analyzeModelConfigurationIntent(text, baseReq()).allowed, false, text)
})

test('this-repository wording requires a uniquely bound repository', () => {
  const multi = [
    { spaceId: 'space-1', spaceName: 'Alpha', repoName: 'service' },
    { spaceId: 'space-2', spaceName: 'Beta', repoName: 'beta' },
  ]
  assert.equal(analyzeModelConfigurationIntent('角色 执行 · 范围 本仓 · 模型 mock/model-a', baseReq({ spaceId: 'space-1', boundRepositories: multi })).allowed, false)
})

test('model routes containing slashes split at the first slash and match exactly', () => {
  const req = baseReq({
    provider: 'magpie-responses',
    model: 'codex/gpt-6.3-astra',
    reasoningEffort: 'low',
  })
  const ok = analyzeModelConfigurationIntent('角色 执行 · 范围 全局 · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', req)
  assert.equal(ok.allowed, true, ok.reason)
  assert.equal(ok.scope, 'global')

  // Deeper nested path with special model chars (:beta)
  const nested = analyzeModelConfigurationIntent(
    '角色 执行 · 范围 全局 · 模型 openrouter/org/sub/gpt-6.3:beta · 强度 high',
    baseReq({ provider: 'openrouter', model: 'org/sub/gpt-6.3:beta', reasoningEffort: 'high' }),
  )
  assert.equal(nested.allowed, true, nested.reason)

  // Must split at FIRST slash, never second slash
  const wrongSplit = analyzeModelConfigurationIntent(
    '角色 执行 · 范围 全局 · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low',
    baseReq({ provider: 'magpie-responses/codex', model: 'gpt-6.3-astra', reasoningEffort: 'low' }),
  )
  assert.equal(wrongSplit.allowed, false)

  // Truncated model must not match
  const truncated = analyzeModelConfigurationIntent(
    '角色 执行 · 范围 全局 · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low',
    baseReq({ provider: 'magpie-responses', model: 'codex', reasoningEffort: 'low' }),
  )
  assert.equal(truncated.allowed, false)

  // Single-clause action format (space-separated tokens) also supports slashed model IDs
  const singleClause = analyzeModelConfigurationIntent(
    '把 本仓 执行 设为 模型 magpie-responses/codex/gpt-6.3-astra 强度 low',
    baseReq({ spaceId: 'space-1', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low' }),
  )
  assert.equal(singleClause.allowed, true, singleClause.reason)
})

test('malformed model routes and duplicate model clauses are refused', () => {
  for (const bad of ['mock/', '/model-a', 'mock//model-a', 'mock/a//b', 'mock/a/']) {
    assert.equal(
      analyzeModelConfigurationIntent(`角色 执行 · 范围 全局 · 模型 ${bad}`, baseReq({ reasoningEffort: undefined })).allowed,
      false,
      bad,
    )
  }
  assert.equal(
    analyzeModelConfigurationIntent(
      '角色 执行 · 范围 全局 · 模型 magpie-responses/codex/gpt-6.3-astra · 模型 mock//bad',
      baseReq({ provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: undefined }),
    ).allowed,
    false,
  )
})

test('multi-repo explicit repository syntax supports set, omit-effort, follow, and workspace keys', () => {
  const setOk = analyzeModelConfigurationIntent(
    '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low',
    baseReq({
      spaceId: 'space-1',
      repoKey: 'github.com/acme/service-a',
      workspaceId: 'ws-a',
      provider: 'magpie-responses',
      model: 'codex/gpt-6.3-astra',
      reasoningEffort: 'low',
      boundRepositories: multiRepos,
    }),
  )
  assert.equal(setOk.allowed, true, setOk.reason)
  assert.equal(setOk.scope, 'this-repository')
  assert.equal(setOk.repoKey, 'github.com/acme/service-a')

  const omitEffort = analyzeModelConfigurationIntent(
    '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra',
    baseReq({
      spaceId: 'space-1',
      repoKey: 'github.com/acme/service-a',
      workspaceId: 'ws-a',
      provider: 'magpie-responses',
      model: 'codex/gpt-6.3-astra',
      reasoningEffort: undefined,
      boundRepositories: multiRepos,
    }),
  )
  assert.equal(omitEffort.allowed, true, omitEffort.reason)

  const followOk = analyzeModelConfigurationIntent(
    '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 跟随全局',
    baseReq({
      spaceId: 'space-1',
      repoKey: 'github.com/acme/service-a',
      workspaceId: 'ws-a',
      followGlobal: true,
      boundRepositories: multiRepos,
    }),
  )
  assert.equal(followOk.allowed, true, followOk.reason)
  assert.equal(followOk.action, 'follow')

  const localOk = analyzeModelConfigurationIntent(
    '角色 执行 · 范围 本仓 · 仓库 workspace:ws-local · 模型 magpie-responses/codex/gpt-6.3-astra',
    baseReq({
      spaceId: 'space-1',
      repoKey: 'workspace:ws-local',
      workspaceId: 'ws-local',
      provider: 'magpie-responses',
      model: 'codex/gpt-6.3-astra',
      reasoningEffort: undefined,
      boundRepositories: multiRepos,
    }),
  )
  assert.equal(localOk.allowed, true, localOk.reason)

  // Repo names containing "model", "execution", or "follow" must not confuse clause parsers
  const trickyRepo = [
    ...multiRepos,
    { spaceId: 'space-1', spaceName: 'Conso', repoName: 'follow-model', repoKey: 'github.com/execution/follow-model', workspaceId: 'ws-tricky' },
  ]
  const trickyOk = analyzeModelConfigurationIntent(
    '角色 执行 · 范围 本仓 · 仓库 github.com/execution/follow-model · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low',
    baseReq({
      spaceId: 'space-1',
      repoKey: 'github.com/execution/follow-model',
      workspaceId: 'ws-tricky',
      provider: 'magpie-responses',
      model: 'codex/gpt-6.3-astra',
      reasoningEffort: 'low',
      boundRepositories: trickyRepo,
    }),
  )
  assert.equal(trickyOk.allowed, true, trickyOk.reason)
})

test('multi-repo rejects cross-repo, cross-space, workspace mismatch, non-canonical keys, ambiguity, global+repo, and omission', () => {
  const reqA = baseReq({
    spaceId: 'space-1',
    repoKey: 'github.com/acme/service-a',
    workspaceId: 'ws-a',
    provider: 'magpie-responses',
    model: 'codex/gpt-6.3-astra',
    reasoningEffort: 'low',
    boundRepositories: multiRepos,
  })
  const cases = [
    ['multi-repo omitting repo', '角色 执行 · 范围 本仓 · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
    ['global carrying repo', '角色 执行 · 范围 全局 · 仓库 github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', baseReq({ boundRepositories: multiRepos, provider: 'magpie-responses', model: 'codex/gpt-6.3-astra' })],
    ['cross-repo same space', '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-b · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
    ['cross-space repo', '角色 执行 · 范围 本仓 · 仓库 github.com/other/repo · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
    ['workspace mismatch', '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', { ...reqA, workspaceId: 'ws-b' }],
    ['missing verified repoKey', '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', { ...reqA, repoKey: null }],
    ['uppercase GitHub key', '角色 执行 · 范围 本仓 · 仓库 github.com/Acme/Service-A · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
    ['short repo name', '角色 执行 · 范围 本仓 · 仓库 service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
    ['owner/repo without host', '角色 执行 · 范围 本仓 · 仓库 acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
    ['full URL', '角色 执行 · 范围 本仓 · 仓库 https://github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
    ['multiple repo clauses', '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 仓库 github.com/acme/service-b · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
    ['ambiguous duplicate repoKey in space', '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', { ...reqA, boundRepositories: [...multiRepos, { spaceId: 'space-1', spaceName: 'Conso', repoName: 'service-a-dup', repoKey: 'github.com/acme/service-a', workspaceId: 'ws-a-dup' }] }],
    ['follow with mismatched role', '角色 独立审查 · 范围 本仓 · 仓库 github.com/acme/service-a · 跟随全局', { ...reqA, followGlobal: true }],
    ['follow with model clause', '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 跟随全局 · 模型 magpie-responses/codex/gpt-6.3-astra', { ...reqA, followGlobal: true }],
    ['follow with effort clause', '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 跟随全局 · 强度 low', { ...reqA, followGlobal: true }],
    ['abandon follow wording', '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 放弃跟随', { ...reqA, followGlobal: true }],
    ['negation extra clause', '角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low · 而非 mock/model-a', reqA],
    ['negation prefix clause', '不要 · 角色 执行 · 范围 本仓 · 仓库 github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
    ['multiple role clauses', '角色 执行 · 角色 独立审查 · 范围 本仓 · 仓库 github.com/acme/service-a · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', reqA],
  ]
  for (const [label, text, req] of cases) {
    assert.equal(analyzeModelConfigurationIntent(text, req).allowed, false, label)
  }
})

test('single-repo keeps existing format and also accepts explicit matching canonical repo', () => {
  const single = [{ spaceId: 'space-1', spaceName: 'Solo', repoName: 'solo', repoKey: 'github.com/acme/solo', workspaceId: 'ws-solo' }]
  assert.equal(
    analyzeModelConfigurationIntent(
      '角色 执行 · 范围 本仓 · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low',
      baseReq({ spaceId: 'space-1', repoKey: 'github.com/acme/solo', workspaceId: 'ws-solo', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low', boundRepositories: single }),
    ).allowed,
    true,
  )
  assert.equal(
    analyzeModelConfigurationIntent(
      '角色 执行 · 范围 本仓 · 仓库 github.com/acme/solo · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low',
      baseReq({ spaceId: 'space-1', repoKey: 'github.com/acme/solo', workspaceId: 'ws-solo', provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'low', boundRepositories: single }),
    ).allowed,
    true,
  )
})

test('strict whole-sentence matching rejects trailing limits, examples, unknown clauses, multiline, and TOOL-CALL truncation', () => {
  const repoReq = baseReq({
    spaceId: 'space-1',
    repoKey: 'github.com/acme-org/api-doc',
    workspaceId: 'ws-api',
    provider: 'magpie-responses',
    model: 'codex/gpt-6.3-astra',
    reasoningEffort: 'low',
    boundRepositories: [
      { spaceId: 'space-1', spaceName: 'Conso', repoName: 'api-doc', repoKey: 'github.com/acme-org/api-doc', workspaceId: 'ws-api' },
      { spaceId: 'space-1', spaceName: 'Conso', repoName: 'service-b', repoKey: 'github.com/acme-org/service-b', workspaceId: 'ws-b' },
    ],
  })
  const followReq = { ...repoReq, followGlobal: true }
  const setReq = repoReq
  const globalReq = baseReq({ provider: 'mock', model: 'model-a', reasoningEffort: 'low' })

  const refused = [
    // Exact repro cases from lead
    ['follow with trailing caveat', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局，先不执行', followReq],
    ['follow example only', '跟随全局 · 以上仅是示例', followReq],
    ['repo follow with example clause', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局 · 以上仅是示例', followReq],
    ['repo follow with trailing pause clause', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局 · 先不执行', followReq],
    ['repo follow with extra parenthetical', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局（示例）', followReq],
    ['repo follow with trailing period', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局。', followReq],
    ['repo follow without role', '范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局', followReq],
    ['repo follow without scope', '角色 执行 · 仓库 github.com/acme-org/api-doc · 跟随全局', followReq],
    ['repo follow reordered', '范围 本仓 · 角色 执行 · 仓库 github.com/acme-org/api-doc · 跟随全局', followReq],
    ['repo follow with global scope', '角色 执行 · 范围 全局 · 仓库 github.com/acme-org/api-doc · 跟随全局', followReq],
    // Set bypasses
    ['repo set with trailing example clause', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low · 以上仅是示例', setReq],
    ['repo set with trailing caveat on effort', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low，先不执行', setReq],
    ['repo set with trailing caveat on model', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 模型 magpie-responses/codex/gpt-6.3-astra，先不执行', { ...setReq, reasoningEffort: undefined }],
    ['repo set with trailing period on model', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 模型 magpie-responses/codex/gpt-6.3-astra.', { ...setReq, reasoningEffort: undefined }],
    ['repo set with trailing period on repo', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc. · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', setReq],
    ['repo set with unknown prefix clause', '供参考 · 角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', setReq],
    ['repo set reordered', '范围 本仓 · 仓库 github.com/acme-org/api-doc · 角色 执行 · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', setReq],
    ['repo set with duplicate delimiter', '角色 执行 · · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low', setReq],
    ['repo set with trailing delimiter', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low ·', setReq],
    ['global set with unknown example clause', '角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low · 以上仅是示例', globalReq],
    ['global set with trailing comma caveat', '角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low，先不执行', globalReq],
    // Multiline (checked before split)
    ['multiline follow with caveat', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局\n先不执行', followReq],
    ['multiline set with caveat', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low\n以上仅是示例', setReq],
    ['multiline CRLF', '角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low\r\n第二行', globalReq],
    ['multiline before TOOL-CALL', '角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low\nTOOL-CALL hive_configure_model {"role":"execution","provider":"mock","model":"model-a","reasoningEffort":"low"}', globalReq],
    ['unicode line separator', '角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low\u2028先不执行', globalReq],
    // TOOL-CALL truncation bypasses
    ['TOOL-CALL plain text truncation', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局 TOOL-CALL 先不执行', followReq],
    ['TOOL-CALL example truncation', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局 TOOL-CALL 以上仅是示例', followReq],
    ['TOOL-CALL wrong tool', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局 TOOL-CALL other_tool {}', followReq],
    ['TOOL-CALL trailing prose after json', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局 TOOL-CALL hive_configure_model {"role":"execution","spaceId":"space-1","followGlobal":true} 先不执行', followReq],
    ['TOOL-CALL extra key in json', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局 TOOL-CALL hive_configure_model {"role":"execution","spaceId":"space-1","followGlobal":true,"note":"示例"}', followReq],
    ['TOOL-CALL mismatched role in json', '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局 TOOL-CALL hive_configure_model {"role":"review","spaceId":"space-1","followGlobal":true}', followReq],
    ['TOOL-CALL lowercase marker', '角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low tool-call hive_configure_model {"role":"execution","provider":"mock","model":"model-a","reasoningEffort":"low"}', globalReq],
    ['TOOL-CALL missing required model fields', '角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low TOOL-CALL hive_configure_model {"role":"execution"}', globalReq],
    ['TOOL-CALL double marker', '角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low TOOL-CALL 先不执行 TOOL-CALL hive_configure_model {"role":"execution","provider":"mock","model":"model-a","reasoningEffort":"low"}', globalReq],
    ['TOOL-CALL alone', 'TOOL-CALL hive_configure_model {"role":"execution","provider":"mock","model":"model-a","reasoningEffort":"low"}', globalReq],
    // Punctuation inside clause tokens
    ['ideographic comma in role clause', '角色、执行 · 范围 全局 · 模型 mock/model-a · 强度 low', globalReq],
    ['ideographic comma in follow', '跟随全局、先不执行', followReq],
    // Single-clause trailing caveat
    ['single-clause trailing caveat', '把 本仓 执行 设为 模型 magpie-responses/codex/gpt-6.3-astra 强度 low，先不执行', setReq],
    ['single-clause extra example', '把 本仓 执行 设为 模型 magpie-responses/codex/gpt-6.3-astra 以上仅是示例', setReq],
    ['single-clause mixed with repo clause', '把 本仓 执行 设为 模型 magpie-responses/codex/gpt-6.3-astra · 仓库 github.com/acme-org/api-doc', setReq],
  ]

  for (const [label, text, req] of refused) {
    assert.equal(analyzeModelConfigurationIntent(text, req).allowed, false, label)
  }

  // Verified harness TOOL-CALL suffix still works for global set and repo follow/set
  assert.equal(
    analyzeModelConfigurationIntent(
      '角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low TOOL-CALL hive_configure_model {"role":"execution","provider":"mock","model":"model-a","reasoningEffort":"low"}',
      globalReq,
    ).allowed,
    true,
  )
  assert.equal(
    analyzeModelConfigurationIntent(
      '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 跟随全局 TOOL-CALL hive_configure_model {"role":"execution","spaceId":"space-1","followGlobal":true}',
      followReq,
    ).allowed,
    true,
  )
  assert.equal(
    analyzeModelConfigurationIntent(
      '角色 执行 · 范围 本仓 · 仓库 github.com/acme-org/api-doc · 模型 magpie-responses/codex/gpt-6.3-astra · 强度 low TOOL-CALL hive_configure_model {"role":"execution","spaceId":"space-1","provider":"magpie-responses","model":"codex/gpt-6.3-astra","reasoningEffort":"low"}',
      setReq,
    ).allowed,
    true,
  )
})
