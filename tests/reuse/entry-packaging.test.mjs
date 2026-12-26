import test from 'node:test'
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

test('package.json 打包清单与 exports 覆盖嵌套目录 lib/reuse/*.js', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('lib/reuse/*.js') || pkg.files.includes('lib/'), 'files 必须包含嵌套 lib/reuse/*.js')
  assert.ok(pkg.exports['./lib/reuse/*'] || pkg.exports['./lib/*'], 'exports 必须允许导入 ./lib/reuse/*')
  const moduleSource = fs.readFileSync(path.join(pluginDir, 'lib/reuse/delivery-reuse.js'), 'utf8')
  assert.equal(moduleSource.includes('dsh-typert-protocol'), false, '复用模块不得新增 Typert Remote 服务')
})

test('真实插件入口 apply 装配 deliveryReuse 并接入 /hive-clear-data', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive204-entry-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const pkgCopy = path.join(tmp, 'pkg')
  fs.cpSync(pluginDir, pkgCopy, { recursive: true, filter: source => path.basename(source) !== 'node_modules' })
  linkHostModules(pkgCopy)
  const mod = await import(pathToFileURL(path.join(pkgCopy, 'index.js')).href)

  const tools = []
  const commands = []
  const answer = { value: CANCEL_CLEAR_LABEL }
  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { get: () => undefined, list: () => [] },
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
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: fn => { fn() },
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const stateDir = path.join(tmp, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const ledgerFile = path.join(stateDir, 'delivery-reuse.json')
  fs.writeFileSync(ledgerFile, JSON.stringify({
    version: 1,
    reuses: {
      'github.com/acme-org/service#900|github.com/acme-org/service#42': {
        consumerKey: 'github.com/acme-org/service#900', sourceKey: 'github.com/acme-org/service#42',
        spaceId: 's1', decision: 'reuse', version: { commits: [], mergeCommits: [], candidateCommits: [], pullRequests: [], branches: [], artifactVersions: [], researchDigests: [], contentDigest: null },
        newScope: [], createdAt: '2026-12-20T00:00:00.000Z',
      },
    },
  }))
  const result = mod.apply(ctx, { stateDir })
  assert.ok(result && result.deliveryReuse, 'apply 必须暴露装配好的 deliveryReuse 服务')
  assert.equal(typeof result.deliveryReuse.verifyAndRecord, 'function')
  assert.equal(typeof result.deliveryReuse.assess, 'function')
  assert.equal(typeof result.deliveryReuse.authorizeConsumerAction, 'function')
  assert.equal(typeof result.deliveryReuse.clearAll, 'function')
  assert.equal(result.deliveryReuse.list({ spaceId: 's1' }).length, 1, '启动时读取既有复用台账且不写入')

  const clearCmd = commands.find(c => c.name === 'hive-clear-data')
  assert.ok(clearCmd, '必须注册 /hive-clear-data 命令')
  answer.value = CANCEL_CLEAR_LABEL
  const cancelled = await clearCmd.handler({ rawInput: '', agent: { id: 'session-x' }, signal: new AbortController().signal })
  assert.equal(cancelled.kind, 'success')
  assert.equal(result.deliveryReuse.list({ spaceId: 's1' }).length, 1, '取消清理时复用台账保留')

  answer.value = CONFIRM_CLEAR_LABEL
  const cleared = await clearCmd.handler({ rawInput: '', agent: { id: 'session-x' }, signal: new AbortController().signal })
  assert.equal(cleared.kind, 'success', JSON.stringify(cleared))
  assert.deepEqual(result.deliveryReuse.list({ spaceId: 's1' }), [], '/hive-clear-data 必须清空 deliveryReuse 内存与台账')
})

test('离线 npm pack 包含嵌套 lib/reuse/delivery-reuse.js，解包后可真实 import 模块与插件入口', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive204-pack-'))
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
  assert.ok(files.includes('lib/reuse/delivery-reuse.js'), 'npm pack 必须打入 lib/reuse/delivery-reuse.js：' + JSON.stringify(files.filter(f => f.includes('reuse'))))
  const tarball = path.join(packOut, entryInfo.filename)
  execFileSync('tar', ['-xzf', tarball, '-C', tmp])
  const unpacked = path.join(tmp, 'package')
  linkHostModules(unpacked)

  const mod = await import(pathToFileURL(path.join(unpacked, 'lib/reuse/delivery-reuse.js')).href)
  assert.equal(typeof mod.createDeliveryReuseService, 'function')
  assert.equal(typeof mod.assessDeliveryReuse, 'function')
  const entry = await import(pathToFileURL(path.join(unpacked, 'index.js')).href)
  assert.equal(typeof entry.apply, 'function')
})

test('scripts/run-reuse 隔离验收脚本返回退出码 0 且输出完整通过摘要', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive204-run-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const outFile = path.join(tmp, 'reuse-check.json')
  const stdout = execFileSync(process.execPath, [path.join(worktreeRoot, 'scripts/run-reuse'), '--json', outFile], {
    cwd: worktreeRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.ok(stdout.length >= 0)
  const summary = JSON.parse(fs.readFileSync(outFile, 'utf8'))
  assert.equal(summary.ok, true, JSON.stringify(summary))
  assert.equal(summary.failed, 0, JSON.stringify(summary))
  assert.ok(summary.passed >= 6, '脚本至少覆盖六类核心验收场景：' + summary.passed)
})
