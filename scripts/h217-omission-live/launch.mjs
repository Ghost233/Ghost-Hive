// Offline synthetic self-test:  node scripts/h217-omission-live/launch.mjs --self-test
// Host boot preflight (0 LLM):  node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-omission-live/launch.mjs --check-host
// Real live trial (costs LLM):  node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-omission-live/launch.mjs --live
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createH217MultiRepoFixture } from '../h217-multi-repo-fixture.mjs'
import { monitorTrial } from '../h217-live/monitor.mjs'
import { parseDeliveryRequirements } from '../../plugin/dsh-ghost-hive/lib/delivery-requirements.js'
import { REPO_SLUG, ISSUE_NUMBERS, issueBody, managerTakeoverPrompt } from './issues.mjs'
import { runEvidenceSelfTest } from './evidence.mjs'

const mode = process.argv[2]
if (process.argv.length !== 3 || !['--self-test', '--check-host', '--live'].includes(mode)) {
  console.error('Choose exactly one mode: --self-test, --check-host, or --live')
  process.exit(2)
}

const here = import.meta.dirname

function runStaticConfigChecks() {
  const baseText = fs.readFileSync(path.join(here, 'base.yml'), 'utf8')
  assert.ok(baseText.includes('supervisorEnabled: false'), 'base.yml must disable supervisorEnabled for deterministic omission recall')
  assert.ok(baseText.includes('stateDir: ROOT/state'), 'base.yml must template stateDir: ROOT/state')
  assert.ok(baseText.includes('baseURL: http://127.0.0.1:3425/v1'), 'base.yml must target local Station model gateway')
  assert.ok(baseText.includes('codex/gpt-6.3-astra') && baseText.includes('codex/gpt-6.2-sol') && baseText.includes('codex/gpt-6-luna'), 'base.yml must include all codex/ model IDs')
  assert.ok(baseText.includes('llm-pi-ai-hive-magpie'), 'base.yml must insert llm-pi-ai-hive-magpie provider')
  const pkg = JSON.parse(fs.readFileSync(path.join(here, 'probe', 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/h217-omission-probe')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  const patchText = fs.readFileSync(path.join(here, 'probe', 'cordis.patch.yml'), 'utf8')
  assert.ok(patchText.includes('@local/h217-omission-probe'))
  for (const number of ISSUE_NUMBERS) {
    const body = issueBody(number)
    assert.ok(body.length < 1900, 'issue body must stay below bodyExcerpt cap')
    assert.ok(body.includes('## 验收标准') && body.includes('- [ ] '), 'issue body must have unchecked acceptance items under 验收标准')
    assert.ok(!/#\d+/.test(body), 'issue body must not reference other issues')
    const req = parseDeliveryRequirements(body)
    assert.notEqual(req.merge?.required, true, 'issue must not require merge')
    assert.notEqual(req.publish?.required, true, 'issue must not require publish')
    assert.notEqual(req.deploy?.required, true, 'issue must not require deploy')
    assert.match(managerTakeoverPrompt(number), new RegExp(REPO_SLUG + '#' + number))
  }
  return { baseYmlOk: true, probeManifestOk: true, issueBodiesValidated: ISSUE_NUMBERS.length }
}

if (mode === '--self-test') {
  const evidenceResult = await runEvidenceSelfTest()
  const staticResult = runStaticConfigChecks()
  console.log(JSON.stringify({ ok: true, mode, staticResult, evidenceResult }, null, 2))
  process.exit(0)
}

process.umask(0o077)
const install = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const cli = path.join(install, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const node = path.join(install, 'node')
fs.accessSync(node, fs.constants.X_OK)
fs.accessSync(cli, fs.constants.R_OK)
runStaticConfigChecks()

const dir = path.join(fs.mkdtempSync('/tmp/hive217-omit-'), 'trial')
console.log(dir)
const m = await createH217MultiRepoFixture({ outDir: dir })
const profile = 'h217-omit'
const pd = path.join(m.dshHome, 'profiles', profile)
for (const name of ['user', 'documents', 'tmp']) fs.mkdirSync(path.join(dir, name))
const guidance = path.join(dir, 'user', '.agents')
fs.mkdirSync(guidance)
fs.writeFileSync(path.join(guidance, 'AGENTS.md'), [
  '# 本地隔离验收（#198 遗漏交接召回）',
  '所有角色仅在当前授权范围内使用 Hive 和本次临时仓库。禁止提权或请求 sandbox_permissions，禁止访问外网、凭据和其他会话日志。',
  '遇到 [HIVE-RECALL] 消息时，请核实当前工单工作树与剩余验收标准，自行继续完成实际提交，或调用 hive_register_wait 登记真实外部等待；不得伪造完成或重复登记。',
].join('\n'), { flag: 'wx' })

const state = JSON.parse(fs.readFileSync(m.ghStorePath, 'utf8'))
for (const number of ISSUE_NUMBERS) {
  const key = REPO_SLUG + '#' + number
  const issue = state.issues[key]
  if (!issue) throw new Error('Missing fixture issue: ' + key)
  issue.title = 'Omission recall proof ' + number
  issue.body = issueBody(number)
}
fs.writeFileSync(m.ghStorePath, JSON.stringify(state, null, 2))

const env = {
  HOME: dir + '/user', TMPDIR: dir + '/tmp', LANG: 'en_US.UTF-8', PATH: m.binDir + ':' + path.dirname(node) + ':/usr/bin:/bin:/usr/sbin:/sbin',
  DSH_HOME: m.dshHome, DSH_PROFILE: profile, DSH_PROFILE_DIR: pd, DSH_NODE_EXECUTABLE: node,
  DSH_INSTALL_DIR: path.dirname(path.dirname(cli)), DSH_TELEMETRY_MODE: 'DISABLED',
  H217_OMIT_ROOT: dir, H217_OMIT_MODE: mode,
  ...(process.env.H217_OMIT_QUIET_MS ? { H217_OMIT_QUIET_MS: process.env.H217_OMIT_QUIET_MS } : {}),
  HIVE_MAGPIE_PLACEHOLDER: 'loopback-placeholder-not-a-credential',
  GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  HIVE_H217_CHECKS: 'source', HIVE_H217_GH_STORE: m.ghStorePath, HIVE_H217_GH_LOG: m.ghLogPath, HIVE_H217_GIT_LOG: m.gitLogPath,
  HIVE_H217_BARE_MAP: JSON.stringify(m.bareRepos), HIVE_H217_GH_PROFILES: JSON.stringify(m.ghProfiles),
}
const opts = { cwd: m.checkouts[REPO_SLUG], env }
execFileSync(node, [cli, '--profile', profile, '--from-default-profile', 'web', '--dump-config'], { ...opts, stdio: 'ignore' })
const pkg = JSON.parse(fs.readFileSync(pd + '/package.json', 'utf8'))
pkg.dependencies ??= {}
const bundles = {
  'dsh-ghost-hive': path.resolve(here, '../../plugin/dsh-ghost-hive'),
  '@local/h217-omission-probe': path.join(here, 'probe'),
}
for (const [name, target] of Object.entries(bundles)) {
  pkg.dependencies[name] = 'file:' + target
  pkg.dsh.profile.bundles.push(name)
  const link = path.join(pd, 'node_modules', name)
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(target, link, 'dir')
}
fs.writeFileSync(pd + '/package.json', JSON.stringify(pkg, null, 2))
const overlay = path.join(dir, 'overlay.yml')
fs.writeFileSync(overlay, fs.readFileSync(path.join(here, 'base.yml'), 'utf8').replaceAll('ROOT', dir))
const server = net.createServer().listen(0, '127.0.0.1')
await once(server, 'listening')
const { port } = server.address()
server.close()
const fd = fs.openSync(dir + '/host.log', 'wx')
const child = spawn(node, [cli, '--profile', profile, '--patch', overlay, '--host', '127.0.0.1', '--port', String(port), '--no-open'],
  { ...opts, stdio: ['ignore', fd, fd, 'pipe'] })
fs.closeSync(fd)
const exists = name => fs.existsSync(path.join(dir, name))
process.exitCode = await monitorTrial(child, mode, exists)
if (process.exitCode === 124) console.error('Trial deadline reached without confirmed shutdown.')
