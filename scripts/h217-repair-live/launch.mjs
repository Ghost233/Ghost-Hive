// Controlled #224 A -> B -> A repair launcher.
// Preflight (no model calls, no handoff):
//   node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-repair-live/launch.mjs --check-host
// Live single-run (uses local loopback magpie 127.0.0.1:3425/v1):
//   node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-repair-live/launch.mjs --live
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { monitorTrial } from '../h217-live/monitor.mjs'
import { createRepairLiveFixture } from './fixture.mjs'

const mode = process.argv[2]
if (process.argv.length !== 3 || !['--check-host', '--live'].includes(mode)) {
  console.error('Choose exactly one mode: --check-host or --live')
  process.exit(2)
}
process.umask(0o077)
const here = import.meta.dirname
const install = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const cli = path.join(install, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const node = path.join(install, 'node')
fs.accessSync(node, fs.constants.X_OK)
fs.accessSync(cli, fs.constants.R_OK)

const dir = path.join(fs.mkdtempSync('/tmp/hive217-repair-live-'), 'trial')
console.log(dir)
const m = await createRepairLiveFixture({ outDir: dir })
const profile = 'h217repair'
const pd = path.join(m.dshHome, 'profiles', profile)
for (const name of ['user', 'documents', 'tmp']) fs.mkdirSync(path.join(dir, name))

const guidance = path.join(dir, 'user', '.agents')
fs.mkdirSync(guidance)
fs.writeFileSync(path.join(guidance, 'AGENTS.md'), [
  '# 本地隔离专项验收（#224 A -> B -> A）',
  '所有角色仅在当前授权范围内使用 Hive 和本次临时仓库（coord 与 repo-a）。禁止提权或请求 sandbox_permissions，禁止访问外网、凭据和其他会话日志。',
  '仅处理 repo-a#1（Task A）和 repo-a#2（Task B），不要处理 repo-b。',
  '执行者在干净工作树运行前台测试，命令首行 # [HIVE-TEST]，第二行 node --test。审查者依据原单验收标准和实际运行证据自主结论。',
].join('\n'), { flag: 'wx' })

// No inherited account, profile, token or Git configuration.
const env = {
  HOME: dir + '/user',
  TMPDIR: dir + '/tmp',
  LANG: 'en_US.UTF-8',
  PATH: m.binDir + ':' + path.dirname(node) + ':/usr/bin:/bin:/usr/sbin:/sbin',
  DSH_HOME: m.dshHome,
  DSH_PROFILE: profile,
  DSH_PROFILE_DIR: pd,
  DSH_NODE_EXECUTABLE: node,
  DSH_INSTALL_DIR: path.dirname(path.dirname(cli)),
  DSH_TELEMETRY_MODE: 'DISABLED',
  H217_REPAIR_ROOT: dir,
  H217_REPAIR_MODE: mode,
  HIVE_MAGPIE_PLACEHOLDER: 'loopback-placeholder-not-a-credential',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  HIVE_H217_CHECKS: 'source',
  HIVE_H217_GH_STORE: m.ghStorePath,
  HIVE_H217_GH_LOG: m.ghLogPath,
  HIVE_H217_GIT_LOG: m.gitLogPath,
  HIVE_H217_BARE_MAP: JSON.stringify(m.bareRepos),
  HIVE_H217_GH_PROFILES: JSON.stringify(m.ghProfiles),
}
const opts = { cwd: m.checkouts['fixture-org/coord'], env }
execFileSync(node, [cli, '--profile', profile, '--from-default-profile', 'web', '--dump-config'], { ...opts, stdio: 'ignore' })
const pkg = JSON.parse(fs.readFileSync(pd + '/package.json', 'utf8'))
pkg.dependencies ??= {}
const bundles = { 'dsh-ghost-hive': path.resolve(here, '../../plugin/dsh-ghost-hive'), '@local/repair217': path.join(here, 'probe') }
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
