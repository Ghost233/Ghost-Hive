import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'
import { loadExecutorSkills } from '../../plugin/dsh-ghost-hive/lib/skills/executor-skills.js'

const PLUGIN = path.resolve('plugin/dsh-ghost-hive')

test('#206 offline npm pack ships hive-executor SKILL.md and the new executor skill modules', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-executor-pack-'))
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
      'package/skills/hive-executor/SKILL.md',
      'package/skills/hive-manager/SKILL.md',
      'package/skills/hive-repo-owner/SKILL.md',
      'package/lib/skills/executor-protocol.js',
      'package/lib/skills/executor-skills.js',
      'package/lib/skills/runtime-skill-installer.js',
      'package/lib/execution.js',
      'package/lib/resume-guidance.js',
      'package/lib/exchange.js',
    ]
    for (const entry of expected) assert.ok(list.includes(entry), `offline npm pack missing ${entry}`)
    const unpack = path.join(tmp, 'unpacked')
    fs.mkdirSync(unpack, { recursive: true })
    execFileSync('tar', ['-xzf', path.join(dest, tgz), '-C', unpack])
    const packedSkills = loadExecutorSkills({ root: path.join(unpack, 'package', 'skills') })
    assert.deepEqual(packedSkills.map(skill => skill.name), ['hive-executor'])
    assert.ok(packedSkills[0].content.length > 1000)
    assert.equal(packedSkills[0].content, loadExecutorSkills()[0].content)
    assert.equal(path.basename(path.dirname(packedSkills[0].path)), 'hive-executor')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
