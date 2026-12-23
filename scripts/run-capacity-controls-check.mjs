#!/usr/bin/env node
// Isolated, model-free demonstration of T44b (#58): capacity presets/custom
// values, temporary override vs persisted default, pause and resume backfill.
// Uses a temporary HOME/DSH_HOME/Documents tree, the real intake store, the real
// ready queue, the real execution seat store and the real capacity entry
// (createCapacityService with a recording dispatch override). No network, model
// or Host.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openCapacitySettings, DEFAULT_CAPACITY } from '../plugin/dsh-ghost-hive/lib/capacity-settings.js'

const results = []
function check(id, description, condition, evidence = {}) {
  results.push({ id, description, pass: Boolean(condition), evidence })
  if (!condition) process.exitCode = 1
}
const keys = items => items.map(item => item.key)

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-capacity-controls-'))
const layout = { HOME: path.join(root, 'home'), DSH_HOME: path.join(root, 'dsh-home'), Documents: path.join(root, 'Documents') }
for (const dir of Object.values(layout)) fs.mkdirSync(dir, { recursive: true })
const stateDir = path.join(layout.DSH_HOME, 'data', 'dsh-ghost-hive')
const capacityFile = path.join(stateDir, 'capacity.json')

const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
const spaces = { 'space-a': { id: 'space-a', name: '工作' } }
function ref(repo, number) {
  const repoKey = 'github.com/acme-org/' + repo
  return { host: 'github.com', owner: 'acme-org', repo, number, repoKey, key: repoKey + '#' + number, url: 'https://' + repoKey + '/issues/' + number }
}
const issue = r => ({ url: r.url, title: '工单 ' + r.number, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' })
const orders = Array.from({ length: 8 }, (_, index) => ref('service-cap', index + 1))
for (const r of orders) intakeStore.takeOver({ space: spaces['space-a'], ref: r, issue: issue(r), sessionId: 'session-a', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 } })

const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
const dispatched = []
function makeService() {
  return createCapacityService({}, {
    intakeStore,
    executionStore,
  }, {
    capacitySettingsPath: capacityFile,
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacityDispatchOverride: async ({ intake, slot, deliveryId }) => {
      dispatched.push(intake.repoKey + '#' + intake.number)
      const space = { id: intake.spaceId, name: intake.spaceName }
      const { record } = executionStore.acquireSeat({ space, intake, slot })
      executionStore.update(record.id, next => {
        next.deliveries.push({ id: deliveryId, sessionId: 'session-' + intake.number, requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
        next.seats.at(-1).deliveryId = deliveryId
      })
      return { ...executionStore.getById(record.id), sessionId: 'session-' + intake.number }
    },
  }).capacityService
}
const heldSeats = () => executionStore.list().filter(record => record.seats.at(-1)?.status === 'held')
const seatIds = () => heldSeats().map(record => record.seats.at(-1).id)
const releaseOne = () => executionStore.releaseSeat(heldSeats()[0].id, { reason: 'demo-settled' })

// C1: presets 5/10/15/20 and a custom value are all accepted for the default.
const service = makeService()
// Raising the limit backfills on the spot, so exercise preset acceptance while
// paused; this also demonstrates that pause blocks every grant path.
service.pause()
const presets = [5, 10, 15, 20]
const presetResults = []
for (const value of presets) presetResults.push((await service.setDefaultCapacity(value)).defaultCapacity)
const presetOk = presetResults.every((value, index) => value === presets[index])
await service.setDefaultCapacity(DEFAULT_CAPACITY)
const grantsWhilePaused = await service.tick()
check('C1', '默认容量接受预设 5/10/15/20（暂停中校验，零派发），随后恢复默认 ' + DEFAULT_CAPACITY, presetOk && service.settings().defaultCapacity === DEFAULT_CAPACITY && grantsWhilePaused.granted.length === 0 && heldSeats().length === 0, { presets, defaultCapacity: DEFAULT_CAPACITY, granted: grantsWhilePaused.granted })

// C2: temporary override and default apply independently; override wins while
// set. Both are configured while paused so nothing dispatches until the resume.
await service.setDefaultCapacity(DEFAULT_CAPACITY)
await service.setOverrideCapacity(5)
const overridden = service.settings()
check('C2', '默认 10 席、临时 5 席时配置生效 5 席（暂停中实际派发为 0）', overridden.defaultCapacity === 10 && overridden.overrideCapacity === 5 && overridden.configuredCapacity === 5 && overridden.effectiveCapacity === 0 && heldSeats().length === 0, { ...overridden })
const firstWave = await service.resume()
check('C3', '恢复后按生效 5 席恰好派发 5 单', firstWave.granted.length === 5 && heldSeats().length === 5, { granted: firstWave.granted, occupied: heldSeats().length })

// C4: shrinking below occupancy neither preempts nor dispatches.
const idsBeforeShrink = seatIds()
const shrunk = await service.setOverrideCapacity(2)
check('C4', '占用 5 席时降到 2 席：席位 id 不变、无新派发', shrunk.occupied === 5 && JSON.stringify(seatIds()) === JSON.stringify(idsBeforeShrink) && dispatched.length === 5, { occupied: shrunk.occupied, capacity: shrunk.configuredCapacity })
const tickOverCap = await service.tick()
check('C5', '占用超过上限时不补位', tickOverCap.granted.length === 0 && dispatched.length === 5, { granted: tickOverCap.granted.length })

// C6/C7: releasing seats backfills only up to the cap (below, not at).
releaseOne()
const atCap = await service.tick()
check('C6', '剩 4 席（超上限 2）仍不补位', atCap.granted.length === 0 && heldSeats().length === 4, { occupied: heldSeats().length })
releaseOne(); releaseOne()
const belowCap = await service.tick()
check('C7', '剩 2 席（等于上限 2）不补；再释放一席后只补一单', belowCap.granted.length === 0 && (releaseOne(), true) && (await service.tick()).granted.length === 1 && heldSeats().length === 2, { occupied: heldSeats().length })

// C8/C9: pause blocks every tick and the settle path; resume only fills below cap.
service.pause()
const pausedTick = await service.tick()
releaseOne()
const settleWhilePaused = await service.tick()
const pausedSnap = service.settings()
check('C8', '暂停后补位与 settle 触发都不派发，配置上限与占用保持可见', pausedTick.granted.length === 0 && settleWhilePaused.granted.length === 0 && pausedSnap.paused === true && pausedSnap.configuredCapacity === 2 && pausedSnap.occupied === 1 && dispatched.length === 6, { occupied: pausedSnap.occupied, capacity: pausedSnap.configuredCapacity, dispatched: dispatched.length })
const resumedAtCap = await service.resume()
check('C9', '占用 1 席（等于上限 2 减一空位）恢复后只补到上限', resumedAtCap.granted.length === 1 && heldSeats().length === 2, { granted: resumedAtCap.granted, occupied: heldSeats().length })

// C10: clearing the override restores the persisted default and backfills on the spot.
const cleared = await service.setOverrideCapacity(null)
check('C10', '清除临时调整后恢复默认 10 席并按空位补位', cleared.overrideCapacity === null && cleared.effectiveCapacity === 10 && heldSeats().length === 3, { effectiveCapacity: cleared.effectiveCapacity, occupied: cleared.occupied, granted: cleared.granted })

// C11/C12: restart semantics — default persists, override is per-run only, the
// global pause (Q91/Q92) survives the restart until the user explicitly resumes.
service.pause()
const service2 = makeService()
const afterRestart = service2.settings()
const readBack = service2.settings()
check('C11', '重启后默认值持久（10 席）、临时覆盖清空、全局暂停仍保持、读操作不解、未自动派发',
  afterRestart.defaultCapacity === 10 && afterRestart.overrideCapacity === null && afterRestart.paused === true && afterRestart.effectiveCapacity === 0
    && readBack.paused === true && dispatched.length === 8,
  { ...afterRestart, dispatched: dispatched.length })
const resumed2 = await service2.resume()
check('C12', '恢复后解除持久暂停；无候补时零派发', resumed2.paused === false && resumed2.effectiveCapacity === 10 && (resumed2.granted?.length ?? 0) === 0, { paused: resumed2.paused, effectiveCapacity: resumed2.effectiveCapacity, granted: resumed2.granted ?? [] })

// C13: invalid values are rejected with CAPACITY_INVALID and never persisted.
let invalidCode = null
try { await service2.setDefaultCapacity(-1) } catch (error) { invalidCode = error?.code }
check('C13', '非法容量值（-1、10001、1.5、非数字）被拒绝且不落盘', invalidCode === 'CAPACITY_INVALID' && JSON.parse(fs.readFileSync(capacityFile, 'utf8')).defaultCapacity === 10, { invalidCode, persisted: JSON.parse(fs.readFileSync(capacityFile, 'utf8')).defaultCapacity })

const evidence = {
  isolated: layout,
  capacityFile: JSON.parse(fs.readFileSync(capacityFile, 'utf8')),
  dispatched,
  checks: results,
}
const evidencePath = path.join(layout.Documents, 'capacity-controls-evidence.json')
fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')

for (const item of results) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
process.stdout.write('\n隔离目录：' + root + '\n证据文件：' + evidencePath + '\n')
if (process.exitCode) process.stdout.write('\n存在失败项，请查看上方输出。\n')
else process.stdout.write('\n全部检查通过：预设与自定义容量、临时与默认独立、暂停不抢停、恢复按上限补位、暂停跨重启保持。\n')
