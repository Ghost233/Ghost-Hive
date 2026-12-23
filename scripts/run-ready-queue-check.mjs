#!/usr/bin/env node
// Isolated, model-free demonstration of T20a ready-queue ordering.
// Uses a temporary HOME/DSH_HOME/Documents tree and the real intake store.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { orderReadyQueue, collectReadyQueue, partitionReadyQueue } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'

const results = []
function check(id, description, condition, evidence = {}) {
  results.push({ id, description, pass: Boolean(condition), evidence })
  if (!condition) process.exitCode = 1
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-ready-queue-'))
const layout = {
  HOME: path.join(root, 'home'),
  DSH_HOME: path.join(root, 'dsh-home'),
  Documents: path.join(root, 'Documents'),
}
for (const dir of Object.values(layout)) fs.mkdirSync(dir, { recursive: true })

const BASE = { ready: true, manualPriority: 0, unlockCount: 0, resume: false, readyAt: '2026-12-21T00:00:00.000Z' }
function entry(overrides = {}) {
  const repoKey = overrides.repoKey ?? 'github.com/acme-org/service-alpha'
  const number = overrides.number ?? 10
  return { key: `${repoKey}#${number}`, repoKey, number, title: `工单 ${number}`, ...BASE, ...overrides }
}
const keys = entries => entries.map(item => item.key)

// Level 1: manual priority, even for a later ready time with fewer unlockables.
const high = entry({ number: 20, manualPriority: 5, readyAt: '2026-12-21T12:00:00.000Z' })
const low = entry({ number: 10, unlockCount: 9, resume: true, readyAt: '2026-12-21T00:00:00.000Z' })
check('L1', '人工优先级最高者先，即使进入更晚、可解锁更少', keys(orderReadyQueue([low, high]))[0] === high.key, { order: keys(orderReadyQueue([low, high])) })

// Level 2: unlockable count.
const many = entry({ number: 2, unlockCount: 3 })
const few = entry({ number: 1, unlockCount: 1 })
check('L2', '优先级相同比较可解锁数，多者先', keys(orderReadyQueue([few, many]))[0] === many.key, { order: keys(orderReadyQueue([few, many])) })

// Level 3: resume first.
const resumed = entry({ number: 2, resume: true, readyAt: '2026-12-21T12:00:00.000Z' })
const fresh = entry({ number: 1, readyAt: '2026-12-21T00:00:00.000Z' })
check('L3', '优先级与可解锁数相同，续做先于新单', keys(orderReadyQueue([fresh, resumed]))[0] === resumed.key, { order: keys(orderReadyQueue([fresh, resumed])) })

// Level 4: ready time, earlier first; unknown last.
const early = entry({ number: 2, readyAt: '2026-12-21T00:00:00.000Z' })
const late = entry({ number: 1, readyAt: '2026-12-21T06:00:00.000Z' })
const unknown = entry({ number: 3, readyAt: null })
check('L4', '前三级相同比较就绪时间，早者先、未知最后', JSON.stringify(keys(orderReadyQueue([late, unknown, early]))) === JSON.stringify([early.key, late.key, unknown.key]), { order: keys(orderReadyQueue([late, unknown, early])) })

// Level 5: full repository, then issue number.
const repoA = entry({ repoKey: 'github.com/acme-org/alpha', number: 9 })
const repoB = entry({ repoKey: 'github.com/acme-org/beta', number: 1 })
const nine = entry({ number: 9 })
const ten = entry({ number: 10 })
check('L5', '五级相同按完整仓库标识，再按 Issue 编号',
  keys(orderReadyQueue([repoB, repoA]))[0] === repoA.key && keys(orderReadyQueue([ten, nine]))[0] === nine.key,
  { repos: keys(orderReadyQueue([repoB, repoA])), numbers: keys(orderReadyQueue([ten, nine])) })

// Stability and blocked exclusion.
const mixed = [entry({ number: 3, manualPriority: 1 }), entry({ number: 1, manualPriority: 1, resume: true }), entry({ number: 2, manualPriority: 1 }), entry({ number: 4, ready: false, manualPriority: 99 })]
check('S1', '相同输入重复排序结果完全一致', JSON.stringify(orderReadyQueue(mixed)) === JSON.stringify(orderReadyQueue(mixed)), { order: keys(orderReadyQueue(mixed)) })
check('S2', '依赖未满足（未就绪）的任务不参与排序', !keys(orderReadyQueue(mixed)).includes('github.com/acme-org/service-alpha#4'), { order: keys(orderReadyQueue(mixed)) })

// Cross-space mixing: swapping space ownership must not change the rule's result.
const alpha = entry({ repoKey: 'github.com/acme-org/alpha', number: 7, spaceId: 'space-a', spaceName: '工作', manualPriority: 3, readyAt: '2026-12-21T12:00:00.000Z' })
const beta = entry({ repoKey: 'github.com/acme-org/beta', number: 2, spaceId: 'space-b', spaceName: '个人', unlockCount: 1 })
const crossOrder = keys(orderReadyQueue([beta, alpha]))
const swappedOrder = keys(orderReadyQueue([{ ...alpha, spaceId: 'space-b', spaceName: '个人' }, { ...beta, spaceId: 'space-a', spaceName: '工作' }]))
check('X1', '两空间混排后进入的高优先级项在前，交换空间归属顺序不变', JSON.stringify(crossOrder) === JSON.stringify(swappedOrder) && crossOrder[0] === alpha.key, { crossOrder, swappedOrder })

// Real intake store in the isolated DSH_HOME.
const storePath = path.join(layout.DSH_HOME, 'data', 'dsh-ghost-hive', 'intakes.json')
const store = openIntakeStore(storePath)
const spaceA = { id: 'space-a', name: '工作' }
const spaceB = { id: 'space-b', name: '个人' }
const ref = (repo, number) => {
  const repoKey = `github.com/acme-org/${repo}`
  return { host: 'github.com', owner: 'acme-org', repo, number, repoKey, key: `${repoKey}#${number}`, url: `https://${repoKey}/issues/${number}` }
}
const issue = (r, title) => ({ url: r.url, title, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' })
const ref5 = ref('service-alpha', 5)
const ref6 = ref('service-alpha', 6)
const ref7 = ref('service-alpha', 7)
const ref3 = ref('service-beta', 3)
const planItem = (r, overrides = {}) => ({
  key: r.key, repoKey: r.repoKey, number: r.number, title: `工单 ${r.number}`, included: true, executableScope: 'ready', dependencies: [],
  queue: { ready: true, readyAt: '2026-12-21T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false }, ...overrides,
})
const plan = { version: 1, items: [
  planItem(ref5),
  planItem(ref6, { dependencies: [ref5.key], queue: { ready: true, readyAt: '2026-12-21T01:00:00.000Z', manualPriority: 2, unlockCount: 0, resume: false } }),
  planItem(ref7, { executableScope: 'takeover-blocked', dependencies: [ref5.key], queue: { ready: false, readyAt: null, manualPriority: 9, unlockCount: 0, resume: false } }),
] }
store.takeOverPlan({
  space: spaceA, rootRef: ref5, rootIssue: issue(ref5, '根单'), plan, sessionId: 'session-a', startRequested: true,
  included: [
    { item: plan.items[0], ref: ref5, issue: issue(ref5, '根单') },
    { item: plan.items[1], ref: ref6, issue: issue(ref6, '子单') },
  ],
})
store.takeOver({ space: spaceB, ref: ref3, issue: issue(ref3, '独立单'), sessionId: 'session-b', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0, resume: true } })
const ref8 = ref('service-alpha', 8)
store.takeOver({ space: spaceA, ref: ref8, issue: issue(ref8, '未授权新单'), sessionId: 'session-a', queue: { ready: true, blockers: [], manualPriority: 0 } })
const read = store.listTakeovers()
const queued = collectReadyQueue(read)
const split = partitionReadyQueue(queued)
check('B1', '真实存储读取后可派发队列：高优先级 > 可解锁多 > 续做', JSON.stringify(keys(split.dispatchable)) === JSON.stringify([ref6.key, ref5.key, ref3.key]), { order: keys(split.dispatchable), reasons: split.dispatchable.map(item => item.reason.text) })
check('B2', '重复读取同一存储结果不变', JSON.stringify(collectReadyQueue(store.listTakeovers())) === JSON.stringify(queued), {})
check('B3', '被阻塞计划项不在队列中', !keys(queued).includes(ref7.key), { order: keys(queued) })
check('B4', '未授权的新就绪项单独列出，不进入可派发队列', JSON.stringify(keys(split.waitingAuthorization)) === JSON.stringify([ref8.key]), { waiting: keys(split.waitingAuthorization), reason: split.waitingAuthorization[0]?.dispatchReason })

// Plugin wiring: stage a copy in the isolated tree and register it with the real DSH tool package.
const dshModules = '/Applications/Ghost DSH Station.app/Contents/Resources/node_modules'
if (fs.existsSync(path.join(dshModules, '@deepseek-ai', 'dsh-tools'))) {
  const staged = path.join(root, 'staged')
  fs.mkdirSync(staged, { recursive: true })
  fs.cpSync(path.resolve('plugin/dsh-ghost-hive'), path.join(staged, 'plugin'), { recursive: true })
  fs.symlinkSync(dshModules, path.join(staged, 'node_modules'), 'dir')
  const { apply } = await import(pathToFileURL(path.join(staged, 'plugin', 'index.js')).href)
  const registered = new Map()
  const ctx = {
    tools: { register: definition => registered.set(definition.name, definition) },
    logger: { info() {} },
    workspaceRegistry: { list: () => [], get: () => undefined },
  }
  apply(ctx, { stateDir: path.join(layout.DSH_HOME, 'data', 'dsh-ghost-hive') })
  const tool = registered.get('hive_list_ready_queue')
  const value = tool ? await tool.execute({}, {}) : { entries: [] }
  const rendered = tool ? tool.output.render({}, value)[0].text : ''
  check('C1', '插件在真实 DSH 工具包下注册 hive_list_ready_queue，并分开可派发与未授权项', Boolean(tool) && value.dispatchable.length === 3 && value.waitingAuthorization.length === 1, { tools: [...registered.keys()], dispatchable: value.dispatchable.length, waitingAuthorization: value.waitingAuthorization.length })
  check('C2', '工具渲染包含跨空间条目、分段与排序理由', rendered.includes('可派发队列') && rendered.includes('未授权的新就绪项') && rendered.includes('理由：') && rendered.includes('工作'), { firstLine: rendered.split('\n')[0] })
} else {
  results.push({ id: 'C1', description: '未找到本机 DSH 工具包，跳过插件注册检查', pass: false, skipped: true })
}

const evidence = {
  isolated: layout,
  storePath,
  pureCrossSpace: { input: [beta, alpha], crossOrder, swappedOrder },
  storedQueue: queued,
  checks: results,
}
const evidencePath = path.join(layout.Documents, 'ready-queue-evidence.json')
fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')

for (const item of results) process.stdout.write(`${item.skipped ? 'SKIP' : item.pass ? 'PASS' : 'FAIL'} ${item.id} ${item.description}\n`)
process.stdout.write(`\n隔离目录：${root}\n证据文件：${evidencePath}\n`)
if (process.exitCode) process.stdout.write('\n存在失败项，请查看上方输出。\n')
else process.stdout.write('\n全部检查通过：排序结果确定，不调用模型。\n')
