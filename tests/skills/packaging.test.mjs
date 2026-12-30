import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'
import { loadRoleSkills } from '../../plugin/dsh-ghost-hive/lib/skills/role-skills.js'

const PLUGIN = path.resolve('plugin/dsh-ghost-hive')

test('#205 package manifest and offline npm pack include every new nested Skill and module', () => {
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
    const list = execFileSync('tar', ['-tzf', path.join(dest, tgz)], { encoding: 'utf8' }).trim().split('\n').map(line => line.replace(/^\.\//, ''))
    const expected = [
      'package/package.json',
      'package/index.js',
      'package/lib/coordinate.js',
      'package/lib/consult.js',
      'package/lib/skills/role-names.js',
      'package/lib/skills/role-protocol.js',
      'package/lib/skills/role-skills.js',
      'package/lib/manager/role-guidance.js',
      'package/lib/owner/role-guidance.js',
      'package/lib/owner/repo-note.js',
      'package/lib/repo/index.js',
      'package/skills/hive-manager/SKILL.md',
      'package/skills/hive-configure-gh-account/SKILL.md',
      'package/skills/hive-init/SKILL.md',
      'package/skills/hive-init/init.mjs',
      'package/lib/repository-account.js',
      'package/skills/hive-repo-owner/SKILL.md',
      'package/skills/hive-reviewer/SKILL.md',
      'package/skills/hive-reviewer/references/requirements.md',
      'package/skills/hive-reviewer/references/code.md',
    ]
    for (const entry of expected) assert.ok(list.includes(entry), `offline npm pack missing ${entry}`)
    // Extract the packed copy and verify its bundled role markdown is complete.
    const unpack = path.join(tmp, 'unpacked')
    fs.mkdirSync(unpack, { recursive: true })
    execFileSync('tar', ['-xzf', path.join(dest, tgz), '-C', unpack])
    const packedSkills = loadRoleSkills({ root: path.join(unpack, 'package', 'skills') })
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