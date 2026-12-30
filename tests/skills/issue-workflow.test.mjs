import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'
import { ISSUE_WORKFLOW_SKILL, loadIssueWorkflowSkills, registerIssueWorkflowSkills } from '../../plugin/dsh-ghost-hive/lib/skills/issue-workflow.js'

const PLUGIN = path.resolve('plugin/dsh-ghost-hive')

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

test('#250 离线 npm pack 包含 issue-workflow SKILL.md 与 plan 模块', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-issue-workflow-pack-'))
  try {
    const cache = path.join(tmp, 'npm-cache')
    const logs = path.join(tmp, 'npm-logs')
    const dest = path.join(tmp, 'pack')
    fs.mkdirSync(cache, { recursive: true })
    fs.mkdirSync(logs, { recursive: true })
    fs.mkdirSync(dest, { recursive: true })
    const packed = spawnSync('npm', ['pack', '--offline', '--pack-destination', dest], {
      cwd: PLUGIN,
      encoding: 'utf8',
      env: { ...process.env, npm_config_cache: cache, npm_config_logs_dir: logs, npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' },
    })
    assert.equal(packed.status, 0, packed.stderr)
    const tgz = fs.readdirSync(dest).find(name => name.endsWith('.tgz'))
    assert.ok(tgz)
    const list = execFileSync('tar', ['-tzf', path.join(dest, tgz)], { encoding: 'utf8' }).trim().split('\n')
    for (const expected of [
      'package/skills/issue-workflow/SKILL.md',
      'package/lib/skills/issue-workflow.js',
      'package/lib/work-record/plan.js',
    ]) {
      assert.ok(list.includes(expected), 'offline npm pack missing ' + expected)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
