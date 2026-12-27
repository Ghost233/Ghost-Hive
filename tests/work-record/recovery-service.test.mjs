import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWorkRecordRecoveryService } from '../../plugin/dsh-ghost-hive/lib/work-record/recovery-service.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('Host 恢复调度单次运行不重入，启动自动执行且 dispose 后周期与手动触发都停止', async () => {
  let calls = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const service = createWorkRecordRecoveryService({
    startupDelayMs: 5, intervalMs: 30,
    run: async () => { calls += 1; if (calls === 1) await gate; return { results: [], pending: [], skipped: [] } },
  })
  service.start()
  for (let i = 0; i < 100 && calls === 0; i++) await sleep(5)
  assert.equal(calls, 1, 'startup 自动触发一次真实运行')
  const concurrent = service.trigger()
  assert.equal(service.trigger(), concurrent, '运行中再次触发复用同一运行，不重入')
  assert.equal(calls, 1)
  release()
  await concurrent
  assert.equal(service.running, false)
  for (let i = 0; i < 100 && calls < 2; i++) await sleep(5)
  assert.ok(calls >= 2, '周期性生命周期定时器继续自动触发')
  await sleep(10)
  service.dispose()
  const afterDispose = calls
  await sleep(100)
  assert.equal(calls, afterDispose, 'dispose 清除周期定时器')
  const stopped = await service.trigger()
  assert.equal(stopped.disposed, true)
  assert.equal(calls, afterDispose, '停用后再次触发不得运行')
  assert.equal(service.disposed, true)
})

test('Host 恢复调度把单次运行异常留在服务内，不逃逸为宿主未处理拒绝', async () => {
  const warnings = []
  const service = createWorkRecordRecoveryService({
    intervalMs: 0, startupDelayMs: 0,
    logger: { warn: message => warnings.push(message) },
    run: async () => { throw new Error('transient internal failure') },
  })
  const result = await service.trigger()
  assert.equal(result.failed, true)
  assert.equal(service.running, false)
  assert.equal(warnings.length, 1)
  service.dispose()
})

test('Host 恢复调度把同步抛错留在服务内，finally 不会引用未初始化运行句柄', async () => {
  const warnings = []
  let calls = 0
  const service = createWorkRecordRecoveryService({
    intervalMs: 0, startupDelayMs: 0,
    logger: { warn: message => warnings.push(message) },
    run: () => {
      calls += 1
      if (calls === 1) throw new Error('synchronous runner failure')
      return Promise.resolve({ results: [], pending: [], skipped: [] })
    },
  })
  const failed = await service.trigger()
  assert.equal(failed.failed, true)
  assert.equal(service.running, false)
  assert.equal(warnings.length, 1)
  const next = await service.trigger()
  assert.equal(next.failed, undefined)
  assert.equal(calls, 2, '同步抛错后必须释放运行句柄，下一次仍可运行')
  assert.equal(service.running, false)
  service.dispose()
})

test('dispose 立即取消已排队但尚未开始的触发，不运行回调也不发起新请求', async () => {
  let calls = 0
  const service = createWorkRecordRecoveryService({ intervalMs: 0, startupDelayMs: 0, run: async () => { calls += 1; return { results: [], pending: [], skipped: [] } } })
  const pending = service.trigger()
  service.dispose()
  const result = await pending
  assert.equal(calls, 0, '卸载后不得执行已排队的微任务恢复')
  assert.equal(result.disposed, true)
  assert.equal(service.running, false)
})

test('dispose 中止在途运行信号并等待其退出，供请求门控停止后续外部动作', async () => {
  let startedResolve
  const started = new Promise(resolve => { startedResolve = resolve })
  let observedSignal = null
  const service = createWorkRecordRecoveryService({
    intervalMs: 0, startupDelayMs: 0,
    run: async ({ signal } = {}) => {
      observedSignal = signal
      startedResolve()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      return { results: [], pending: [], skipped: [], aborted: signal.aborted }
    },
  })
  const pending = service.trigger()
  await started
  service.dispose()
  const result = await pending
  assert.equal(result.aborted, true)
  assert.equal(observedSignal.aborted, true)
  assert.equal(service.running, false)
})
