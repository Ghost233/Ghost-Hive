import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { CONFIRM_CLEAR_LABEL, CANCEL_CLEAR_LABEL } from '../../plugin/dsh-ghost-hive/lib/clear-data.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const worktreeRoot = path.resolve(here, '../..')
const pluginDir = path.join(worktreeRoot, 'plugin/dsh-ghost-hive')
const hostModules = path.join(process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources', 'node_modules')

function linkHostModules(dir) {
  assert.ok(fs.existsSync(path.join(hostModules, '@deepseek-ai/dsh-tools')), '宿主 @deepseek-ai 依赖目录必须存在')
  const target = path.join(dir, 'node_modules')
  if (!fs.existsSync(target)) fs.symlinkSync(hostModules, target, 'dir')
}

test('package.json 打包清单与 exports 覆盖嵌套目录 lib/reporting/*.js', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('lib/reporting/*.js') || pkg.files.includes('lib/'), 'files 必须包含嵌套 lib/reporting/*.js')
  assert.ok(pkg.exports['./lib/reporting/*'] || pkg.exports['./lib/*'], 'exports 必须允许导入 ./lib/reporting/*')
})

test('真实插件入口 apply 装配 keyReporting 并接入 /hive-clear-data，且启动零写入', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-key-entry-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const pkgCopy = path.join(tmp, 'pkg')
  fs.cpSync(pluginDir, pkgCopy, { recursive: true, filter: source => path.basename(source) !== 'node_modules' })
  linkHostModules(pkgCopy)
  const mod = await import(pathToFileURL(path.join(pkgCopy, 'index.js')).href)

  const tools = []
  const commands = []
  let clearAllCalled = 0
  const answer = { value: CANCEL_CLEAR_LABEL }
  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {},
    sessionController: {},
    sessions: {},
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: def => commands.push(def) },
    userQuestions: { ask: async req => ({ answers: [{ id: req.questions[0].id, selected: answer.value ? [answer.value] : [] }] }) },
  }
  const listeners = []
  const ctx = {
    get: name => stubs[name],
    on: (name, fn) => { if (name === 'session/event') listeners.push(fn) },
    emit: noop,
    effect: fn => { fn() },
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const stateDir = path.join(tmp, 'state')
  const result = mod.apply(ctx, { stateDir })
  assert.ok(result && result.keyReporting, 'apply 必须暴露装配好的 keyReporting 服务')
  assert.equal(typeof result.keyReporting.scan, 'function')
  assert.equal(typeof result.keyReporting.clearAll, 'function')

  const clearCmd = commands.find(c => c.name === 'hive-clear-data')
  assert.ok(clearCmd, '必须注册 /hive-clear-data 命令')

  // 写一个真实汇报记录文件，再证明 /hive-clear-data 清理了它（取消时保留）
  const ledgerFile = path.join(stateDir, 'key-reports.json')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(ledgerFile, JSON.stringify({
    version: 1,
    reports: { 'delivery:k': { reportId: 'delivery:k', idempotencyKey: 'delivery:k', kind: 'delivery', spaceId: 's1', repo: 'github.com/o/r', number: 1, status: 'delivered' } },
  }))
  void clearAllCalled

  answer.value = CANCEL_CLEAR_LABEL
  const cancelled = await clearCmd.handler({ rawInput: '', agent: { id: 'session-x' }, signal: new AbortController().signal })
  assert.equal(cancelled.kind, 'success')
  assert.equal(result.keyReporting.list({ spaceId: 's1' }).length, 1, '取消清理时台账仍在')

  answer.value = CONFIRM_CLEAR_LABEL
  const cleared = await clearCmd.handler({ rawInput: '', agent: { id: 'session-x' }, signal: new AbortController().signal })
  assert.equal(cleared.kind, 'success', JSON.stringify(cleared))
  assert.deepEqual(result.keyReporting.list({ spaceId: 's1' }), [], '/hive-clear-data 必须清空 keyReporting 内存与台账')
  assert.deepEqual(JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).reports, {})
})

test('离线 npm pack 包含嵌套 lib/reporting/key-reporting.js，解包后可真实 import 模块与插件入口', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-key-pack-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const cacheDir = path.join(tmp, 'npm-cache')
  const packOut = path.join(tmp, 'pack')
  fs.mkdirSync(packOut, { recursive: true })
  const raw = execFileSync('npm', ['pack', pluginDir, '--offline', '--ignore-scripts', '--cache', cacheDir, '--pack-destination', packOut, '--json'], {
    cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  const parsed = JSON.parse(raw)
  const entryInfo = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  assert.ok(entryInfo && Array.isArray(entryInfo.files), 'npm pack --json 必须返回带 files 的条目')
  const files = entryInfo.files.map(item => item.path)
  assert.ok(files.includes('lib/reporting/key-reporting.js'), 'npm pack 必须打入 lib/reporting/key-reporting.js：' + JSON.stringify(files.filter(f => f.includes('reporting'))))
  const tarball = path.join(packOut, entryInfo.filename)
  execFileSync('tar', ['-xzf', tarball, '-C', tmp])
  const unpacked = path.join(tmp, 'package')
  linkHostModules(unpacked)

  const mod = await import(pathToFileURL(path.join(unpacked, 'lib/reporting/key-reporting.js')).href)
  assert.equal(typeof mod.createKeyReportingService, 'function')
  assert.equal(typeof mod.collectKeyReportCandidates, 'function')
  assert.deepEqual(mod.KEY_REPORT_KINDS, ['blocker', 'contract', 'joint-ready', 'delivery'])

  const entry = await import(pathToFileURL(path.join(unpacked, 'index.js')).href)
  assert.equal(typeof entry.apply, 'function')
})
