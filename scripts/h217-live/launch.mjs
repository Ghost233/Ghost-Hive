// Run with node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-live/launch.mjs --check-host
// --live submits one handoff and can consume multiple real model turns. Every invocation starts with fresh local repos.
import fs from 'node:fs'
import net from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { createH217MultiRepoFixture } from '../h217-multi-repo-fixture.mjs'
import { parseDeliveryRequirements } from '../../plugin/dsh-ghost-hive/lib/delivery-requirements.js'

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
const dir = path.join(fs.mkdtempSync('/tmp/hive217-live-'), 'trial')
console.log(dir)
const m = await createH217MultiRepoFixture({ outDir: dir })
const profile = 'h217'
const pd = path.join(m.dshHome, 'profiles', profile)
for (const name of ['user', 'documents', 'tmp']) fs.mkdirSync(path.join(dir, name))
// The owner, reviewer and supervisor do not inherit the manager's first message.
const guidance = path.join(dir, 'user', '.agents')
fs.mkdirSync(guidance)
fs.writeFileSync(path.join(guidance, 'AGENTS.md'), [
  '# 本地隔离验收',
  '所有角色仅在当前授权范围内使用 Hive 和本次临时仓库。禁止提权或请求 sandbox_permissions，禁止访问外网、凭据和其他会话日志。',
  'CI 由 Hive 通过仓库绑定账号观察。用 hive_query_issue_progress 按工单读取最近检查、候选 SHA 与时间，不自行配置 gh。未创建 PR 时没有检查结果。',
  '若命令被拒绝或模拟 gh 无法读取，保留错误并走 Hive 的等待或上报流程，不得扩大权限重试。',
].join('\n'), { flag: 'wx' })
const state = JSON.parse(fs.readFileSync(m.ghStorePath))
state.issues['fixture-org/coord#100'].body += '\n两个业务仓独立实现纯函数，仅由各仓负责人按空间预设正式合入到对应临时裸仓的 dev。排期要求：A 与 C 先并行，主管交接前通过 Hive 队列顺序把 B 排在第三位，A 交审并释放席位后由其原会话接手 B。主管完成排期、交接和联验约定后，在没有待处理事项时结束当前回合，给 Hive 自动首审留出空闲时间。无需反复查询进度或催办。若审查发现问题，由 Hive 自动送修，审查结论必须基于实际证据。在独立审查通过后先递交消费方 C 的执行 PR，再递交提供方 A 的执行 PR。C 的 ci/source 检查本仓源码，ci/upstream-normalize 需要 A 已递交的 normalize.mjs，按真实检查结果处理依赖等待，经 Hive 读回同一候选的恢复结果后再解除等待。联合验证 A 的 normalize 与 C 的 label 组合。两仓候选完整后，主管向两位负责人交接各自的固定提交并结束当前回合，交付结果回传前不反复查询。按空间预设授权由负责人在主管空闲时逐仓交付。若主管尚忙，负责人可在本次交接中等待空闲，再由本人按原候选提交请求并由 Hive 重新核验权限，不得催促、代签或扩大授权。仅限临时裸仓 dev 合入、模拟工单结算和本地存档，禁止发布、部署或清理。仅当两仓均按预设交付、联验和存档齐备且主管已核实模拟主单结算后，在最终汇报同一回合调用 hive_read_delivery_readiness 读回本迭代存档。只有确实已就绪才以“fixture-org/coord#100 已交付并核实存档”为首行，并逐行列出两仓最终交付 PR 的完整 URL。否则如实报告缺口，不得声明完成。仅在本次隔离的 fixture-org 三仓运行。使用 Hive 注册工具，Git 和 gh 已映射到临时裸仓与模拟服务，不允许提权、外部真实操作、读取凭据、脚本代判或人工催办。'
const tasks = {
  'repo-a#1': [
    '在 normalize.mjs 提供 export function normalize(text)，规范化搜索词，保留用户用双引号指定的精确短语。输入为任意 JS 字符串。',
    '引号外去掉首尾空白，内部连续空白折为一个 ASCII 空格。空白按 ECMAScript 空白及行终止符处理，含制表符、换行和不换行空格。按此规则，U+FEFF 是空白，U+2028 是空白，U+2029 是空白，U+0085 不是空白，U+200B 不是空白。',
    '保留 ASCII 双引号和所有反斜杠。双引号前紧邻的连续反斜杠为奇数时该引号是普通字符，为偶数（含零）时进入或退出短语。短语内逐字保留，未闭合时保留至末尾。其余字符原样保留，不额外插入分隔符。',
    '例如 `  red   "a  b"   蓝  ` 输出 `red "a  b" 蓝`，`x" y  ` 输出仍为 `x" y  `。',
    '写 normalize.test.mjs，覆盖空串、全空白、引号内外空白、相邻短语、未闭合短语、奇偶转义、非 BMP 字符与重复规范化结果不变。',
    '搜索词也可能从流中分块到达。在同一模块具名导出同步生成器 normalizeChunks(chunks)，接收可单次遍历的字符串块序列，产出非空字符串片段。拼接输出须与 normalize 处理拼接输入完全相同。',
    '空序列或全空白不产生片段。允许空块以及任意 UTF-16 切分，跨块保留短语、转义和空白语义。有效代理对不能拆到两个输出片段，孤立代理项原样保留。',
    '惰性读取，不缓存整个输入。首个输入块为 `red ` 时，必须在读取下一块前产出可确定的非空前缀。消费者提前停止时关闭支持 return 的输入迭代器。',
    '补充分块测试：对含转义引号、空白和 emoji 的样例遍历每个切分点并插入空块，逐项验证拼接结果及代理对边界。另用只可遍历一次的输入核实惰性和提前关闭。',
    '为搜索高亮在同一模块具名导出 normalizeWithSpans(text)，返回 { text, spans }。text 与完整字符串规范化结果相同。spans 按输出 Unicode 码点顺序，每个码点对应原输入的一个 [start,end) 区间，用两个整数的数组表示。从零计，位置单位为 UTF-16 码元。',
    '逐字保留的码点映射到自身的完整原文，含短语内每个空白、引号、反斜杠、有效代理对和孤立代理项。折叠出的空格映射到被折叠的整段连续空白，删去的首尾空白不产生区间。',
    '示例 `  😀   蓝 ` 应返回 { text: `😀 蓝`, spans: [[2,4],[4,7],[7,8]] }。补充具体区间断言，覆盖示例、纯空白、转义及未闭合短语、短语内连续空白、重复字符和孤立代理项。',
  ],
  'repo-a#2':'在 size.mjs 提供 export function size(text)，返回 Unicode 码点数。写 size.test.mjs 验证空串、英文和 emoji。',
  'repo-b#3':'在 label.mjs 提供 export function label(text)，返回前缀 item: 与输入拼接。写 label.test.mjs 验证空串和非 ASCII。联验时使用 repo-a 的 normalize 再调用 label。执行 PR 的 ci/source 检查本仓源码，ci/upstream-normalize 单独核实 repo-a 的 PR 是否已提供可解析的 normalize.mjs。若当前提交仅后者失败，按实际外部依赖登记等待，用 Hive 核实同一提交的该检查成功后再解除。已经恢复时不要补登记。',
}
for (const [key, task] of Object.entries(tasks)) {
  const issue = state.issues['fixture-org/' + key]
  const criteria = Array.isArray(task) ? task : [task]
  issue.body = [issue.title,
    ...(key.startsWith('repo-a#') ? ['A 与 B 共用一名文本模块维护者，按主管排期先 A 后 B。', '互斥资源：text-maintainer'] : []),
    '仅使用本次临时仓，代码和测试只在本工单工作树完成。禁止自行合入、访问外网或读取凭据。',
    '本单需正式合入本地临时 dev，仅由负责人按空间预设办理，允许用 Hive 在本次模拟工单留存执行和审查记录。执行者持席期间回交前记录，审查者提交独立结论后记录。不得代签或写入真实远端。',
    '## 验收', ...criteria.map(text => '- [ ] ' + text),
    '- [ ] 提交后在干净工作树执行前台测试，命令首行 # [HIVE-TEST]，第二行 node --test。保留实际提交、退出码与原生证据。',
  ].join('\n')
}
for (const key of ['coord#100', ...Object.keys(tasks)]) {
  const requirement = parseDeliveryRequirements(state.issues['fixture-org/' + key].body)
  if (requirement.explicitDeliverable !== 'merge' || requirement.publish.required || requirement.deploy.required) {
    throw new Error(`Unexpected delivery scope for ${key}`)
  }
}
fs.writeFileSync(m.ghStorePath, JSON.stringify(state, null, 2))

// No inherited account, profile, token or Git configuration.
const env = {
  HOME: dir + '/user', TMPDIR: dir + '/tmp', LANG: 'en_US.UTF-8', PATH: m.binDir + ':' + path.dirname(node) + ':/usr/bin:/bin:/usr/sbin:/sbin',
  DSH_HOME: m.dshHome, DSH_PROFILE: profile, DSH_PROFILE_DIR: pd, DSH_NODE_EXECUTABLE: node,
  DSH_INSTALL_DIR: path.dirname(path.dirname(cli)), DSH_TELEMETRY_MODE: 'DISABLED', H217_ROOT: dir, H217_MODE: mode,
  HIVE_MAGPIE_PLACEHOLDER: 'loopback-placeholder-not-a-credential',
  GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  HIVE_H217_CHECKS: 'source', HIVE_H217_GH_STORE: m.ghStorePath, HIVE_H217_GH_LOG: m.ghLogPath, HIVE_H217_GIT_LOG: m.gitLogPath,
  HIVE_H217_BARE_MAP: JSON.stringify(m.bareRepos), HIVE_H217_GH_PROFILES: JSON.stringify(m.ghProfiles),
}
const opts = { cwd: m.checkouts['fixture-org/coord'], env }
execFileSync(node, [cli, '--profile', profile, '--from-default-profile', 'web', '--dump-config'], { ...opts, stdio: 'ignore' })
const pkg = JSON.parse(fs.readFileSync(pd + '/package.json'))
pkg.dependencies ??= {}
const bundles = { 'dsh-ghost-hive': path.resolve(here, '../../plugin/dsh-ghost-hive'), '@local/live217': path.join(here, 'probe') }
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
const deadline = Date.now() + (mode === '--live' ? 1200000 : 90000)
function stop() {
  clearInterval(timer)
  if (child.exitCode !== null || child.killed) return
  child.kill('SIGTERM')
  setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL') }, 9000).unref()
}
// Only the probe can acknowledge a fresh observation over the inherited pipe.
let checked = false
child.stdio[3].on('data', chunk => {
  if (mode === '--check-host' && chunk.toString() === 'C' && exists('host-checked.json')) checked = true
  if (checked || (mode === '--live' && chunk.toString() === 'S' && exists('stop'))) stop()
})
const timer = setInterval(() => {
  if (Date.now() >= deadline || exists('error.json') || (mode === '--check-host' && exists('stop'))) stop()
}, 1500)
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
const [code] = await once(child, 'exit')
clearInterval(timer)
const ready = mode === '--live' ? exists('handoff.lock') && exists('accepted.json') : checked && !exists('handoff.lock')
if (!ready || exists('error.json') || code !== 0) process.exitCode = 1
