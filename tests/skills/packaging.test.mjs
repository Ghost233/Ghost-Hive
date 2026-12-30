import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'
import { loadExecutorSkills } from '../../plugin/dsh-ghost-hive/lib/skills/executor-skills.js'
import { loadRoleSkills } from '../../plugin/dsh-ghost-hive/lib/skills/role-skills.js'

const PLUGIN = path.resolve('plugin/dsh-ghost-hive')

test('offline npm pack includes required modules and loads bundled skills from the archive', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-ghost-hive')
  assert.equal(pkg.private, true)
  assert.ok(Array.isArray(pkg.files))
  for (const pattern of ['index.js', 'lib/*.js', 'lib/owner/*.js', 'lib/skills/*.js', 'lib/manager/*.js', 'skills', 'docs', 'icon.svg']) {
    assert.ok(pkg.files.includes(pattern), `package.json files missing ${pattern}`)
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-role-pack-'))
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
    assert.equal(packed.status, 0, `offline npm pack failed: ${packed.error?.message ?? ''}\n${packed.stderr}\n${packed.stdout}`)
    const tgz = fs.readdirSync(dest).find(name => name.endsWith('.tgz'))
    assert.ok(tgz, 'npm pack produced a tarball')
    const unpack = path.join(tmp, 'unpacked')
    fs.mkdirSync(unpack, { recursive: true })
    execFileSync('tar', ['-xzf', path.join(dest, tgz), '-C', unpack])
    const root = path.join(unpack, 'package')
    const required = [
      'index.js',
      'lib/automation/event-service.js',
      'lib/automation/store.js',
      'lib/clear-data.js',
      'lib/coalesce/service.js',
      'lib/consult.js',
      'lib/coordinate.js',
      'lib/exchange.js',
      'lib/execution.js',
      'lib/intake.js',
      'lib/manager/role-guidance.js',
      'lib/owner/arrangement-service.js',
      'lib/owner/arrangement-store.js',
      'lib/owner/arrangement.js',
      'lib/owner/convert.js',
      'lib/owner/repo-note.js',
      'lib/owner/role-guidance.js',
      'lib/owner/split.js',
      'lib/owner-async.js',
      'lib/repo/index.js',
      'lib/repository-account.js',
      'lib/resume-guidance.js',
      'lib/skills/executor-protocol.js',
      'lib/skills/executor-skills.js',
      'lib/skills/issue-workflow.js',
      'lib/skills/role-names.js',
      'lib/skills/role-protocol.js',
      'lib/skills/role-skills.js',
      'lib/skills/runtime-skill-installer.js',
      'lib/suggestions/evidence.js',
      'lib/suggestions/service.js',
      'lib/suggestions/store.js',
      'lib/work-record/plan.js',
      'package.json',
      'skills/hive-executor/SKILL.md',
      'skills/hive-init/SKILL.md',
      'skills/hive-init/init.mjs',
      'skills/hive-manager/SKILL.md',
      'skills/hive-repo-owner/SKILL.md',
      'skills/hive-reviewer/SKILL.md',
      'skills/hive-reviewer/references/code.md',
      'skills/hive-reviewer/references/requirements.md',
      'skills/issue-workflow/SKILL.md',
    ]
    assert.deepEqual(required.filter(file => !fs.existsSync(path.join(root, file))), [], 'missing files in npm archive')
    assert.equal(fs.existsSync(path.join(root, 'skills/hive-configure-gh-account')), false)
    const skills = { root: path.join(root, 'skills') }
    const executors = loadExecutorSkills(skills)
    assert.equal(executors.length, 1)
    const [executor] = executors
    assert.equal(executor.name, 'hive-executor')
    assert.equal(path.basename(path.dirname(executor.path)), 'hive-executor')
    assert.ok(executor.content.length > 1000)
    assert.equal(executor.content, loadExecutorSkills()[0].content)
    const packedSkills = loadRoleSkills(skills)
    assert.deepEqual(packedSkills.map(skill => skill.name), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
    for (const skill of packedSkills) {
      assert.ok(skill.content.length > 500)
      assert.ok(fs.existsSync(path.join(unpack, 'package', 'skills', path.basename(path.dirname(skill.path)), 'SKILL.md')))
    }
    assert.deepEqual(packedSkills.map(skill => skill.content), loadRoleSkills().map(skill => skill.content))
    for (const relPath of [
      'skills/hive-reviewer/SKILL.md',
      'skills/hive-reviewer/references/requirements.md',
      'skills/hive-reviewer/references/code.md',
    ]) {
      assert.equal(
        fs.readFileSync(path.join(unpack, 'package', relPath), 'utf8'),
        fs.readFileSync(path.join(PLUGIN, relPath), 'utf8'),
        `unpacked ${relPath} must match source`,
      )
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
