import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeModelConfigurationIntent } from '../plugin/dsh-ghost-hive/lib/intake.js'

const baseReq = (extra = {}) => ({
  role: 'execution', spaceId: null, followGlobal: false,
  provider: 'mock', model: 'model-a', reasoningEffort: 'low',
  boundRepositories: [{ spaceId: 'space-1', spaceName: 'Alpha', repoName: 'service' }],
  ...extra,
})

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
