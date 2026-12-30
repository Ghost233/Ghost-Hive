import test from 'node:test'
import assert from 'node:assert/strict'
import { spaceManagerGuidance } from '../../plugin/dsh-ghost-hive/lib/manager/consult-guidance.js'

test('space manager guidance prioritizes consultation, permits read-only source verification and simple non-business work, and keeps formal development gated', () => {
  const text = spaceManagerGuidance({ spaceId: 'space-demo' })
  assert.match(text, /Ghost Hive 项目主管/)
  assert.match(text, /空间 ID space-demo/)
  assert.match(text, /hive_list_spaces/)
  assert.match(text, /按业务仓.*hive_consult_owner/)
  assert.match(text, /默认先咨询/)
  assert.match(text, /只读核实源码/)
  assert.match(text, /授权内.*调查.*需求整理.*简单非业务.*代码工作/)
  assert.match(text, /业务开发归对应仓库/)
  assert.match(text, /无需工单/)
  assert.match(text, /讨论和规划本身不授权开工/)
  assert.match(text, /先分析工单.*hive_read_project_map.*hive_generate_repo_description/)
  assert.match(text, /hive_query_issue_progress.*原生执行回执/)
  assert.match(text, /收到简介或阻塞通知后回到原单/)
  assert.doesNotMatch(text, /只有用户明确指定工单/)
})
