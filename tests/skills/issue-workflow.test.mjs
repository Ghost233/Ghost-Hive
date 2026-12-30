import test from 'node:test'
import assert from 'node:assert/strict'
import { ISSUE_WORKFLOW_SKILL, loadIssueWorkflowSkills, registerIssueWorkflowSkills } from '../../plugin/dsh-ghost-hive/lib/skills/issue-workflow.js'

test('#250 issue-workflow Skill 可独立使用并包含全部协议要素', () => {
  assert.equal(ISSUE_WORKFLOW_SKILL, 'issue-workflow')
  const skills = loadIssueWorkflowSkills()
  assert.equal(skills.length, 1)
  const skill = skills[0]
  assert.equal(skill.name, 'issue-workflow')
  assert.equal(skill.source, 'bundled')
  assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true })
  assert.match(skill.content, /^---\nname: issue-workflow\n/)
  // Core invariants documented for standalone external tools
  for (const token of ['待执行', '进行中', '阻塞', '失败', '完成', '取消', '已拆分', 'ghost-hive-issue-plan v1', '不改', '脱敏', '普通命令流水', '脱敏占位', '截断', '分页不全', 'host/owner/repo#号', '多个计划标记', '不输出凭据', '不可核实']) {
    assert.ok(skill.content.includes(token), 'SKILL.md missing: ' + token)
  }

  // Register & dispose cleanly
  const registered = []
  let disposed = 0
  const disposers = registerIssueWorkflowSkills({
    register(entry) {
      registered.push(entry)
      return () => { disposed += 1 }
    },
  })
  assert.equal(registered.length, 1)
  assert.equal(disposers.length, 1)
  disposers[0]()
  assert.equal(disposed, 1)
})
