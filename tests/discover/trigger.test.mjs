// TDD acceptance for #152: new-issue and added-label takeover triggers without first-scan backfill.
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createDiscoveryService, createGhDiscoveryAdapter } from '../../plugin/dsh-ghost-hive/lib/discover/index.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { ALPHA, BETA, T0, makeWorld, makeNative, tempDir, cleanup } from './helpers.mjs'

const nowIso = ms => new Date(ms).toISOString()
const mainAgent = (sid = 'session-main-alpha') => ({ session: { id: sid } })
function ghIssue(n, overrides = {}) {
  return {
    number: n,
    title: overrides.title ?? ('工单 ' + n),
    body: overrides.body ?? '',
    state: overrides.state ?? 'open',
    author: overrides.author ?? 'bob',
    labels: overrides.labels ?? [],
    createdAt: overrides.createdAt ?? nowIso(T0 - 86_400_000),
    updatedAt: overrides.updatedAt ?? nowIso(T0 - 3_600_000),
    url: 'https://github.com/acme-org/service-alpha/issues/' + n,
    ...(overrides.extra ?? {}),
  }
}
const labelNames = labels => labels.map(item => typeof item === 'string' ? item : item.name)
function setLabels(issues, n, labels, extra = {}) {
  const target = issues.find(item => item.number === n)
  target.labels = labels
  target.updatedAt = nowIso(extra.at ?? (T0 + 300_000))
}

function makeHarness({ adapterOverride = null, nowFn = () => T0 + 60_000, initialIssues = {} } = {}) {
  const stateDir = tempDir()
  const world = makeWorld()
  let intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOver({
    space: world.spaces[0],
    ref: { host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 1, repoKey: ALPHA, key: ALPHA + '#1', url: 'https://github.com/acme-org/service-alpha/issues/1' },
    issue: { number: 1, title: '人工接管基线单', state: 'OPEN', labels: [], url: 'https://github.com/acme-org/service-alpha/issues/1', updatedAt: nowIso(T0 - 5000) },
    sessionId: 'session-main-alpha', startRequested: false,
  })
  intakeStore.takeOver({
    space: world.spaces[1],
    ref: { host: 'github.com', owner: 'acme-org', repo: 'service-beta', number: 2, repoKey: BETA, key: BETA + '#2', url: 'https://github.com/acme-org/service-beta/issues/2' },
    issue: { number: 2, title: 'Beta 主单', state: 'OPEN', labels: [], url: 'https://github.com/acme-org/service-beta/issues/2', updatedAt: nowIso(T0 - 5000) },
    sessionId: 'session-main-beta', startRequested: false,
  })
  const record = { listed: [], prompts: 0, injected: [], execCalls: [] }
  const native = makeNative(record)
  native.agentFor('session-main-alpha')
  native.agentFor('session-main-beta')
  const repos = { [ALPHA]: initialIssues[ALPHA] ?? [], [BETA]: initialIssues[BETA] ?? [] }
  const innerAdapter = adapterOverride ?? {
    async listIssues(repoKey) { return repos[repoKey] ?? [] },
  }
  const adapter = {
    ...innerAdapter,
    async listIssues(repoKey, opts) {
      record.listed.push({ repoKey, mode: opts?.mode, spaceId: opts?.spaceId })
      return innerAdapter.listIssues(repoKey, opts)
    },
  }
  const make = () => createDiscoveryService({ stateDir, store: world.store, intakeStore, workspaceRegistry: world.registry, adapter, now: nowFn, nativeServices: native.nativeServices })
  return {
    stateDir, world, record, repos, native, adapter, make,
    get intakeStore() { return intakeStore },
    reopenIntakeStore() { intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json')); return intakeStore },
    service: make(),
  }
}
function discoveryIntakes(h) { return h.intakeStore.listTakeovers().filter(r => r.origin?.kind === 'discovery') }

test('#152 first observation verifies label events after enable, retries incomplete reads and ignores edits', async t => {
  const reads = []
  const issues = [40, 41, 42, 43].map(n => ghIssue(n, { author: 'alice', labels: ['Bug'], updatedAt: nowIso(T0 + 90000) }))
  let limited = true
  const adapter = createGhDiscoveryAdapter({ exec: async (_, args) => {
    const endpoint = args.at(-1)
    if (!endpoint.includes('/events?')) return { stdout: JSON.stringify([issues]) }
    const n = Number(endpoint.split('/').at(-2))
    reads.push(n)
    if (n === 41 && limited) throw new Error('HTTP 403 rate limit')
    const event = { event: 'labeled', label: { name: 'bug' }, created_at: nowIso(T0 + (n === 42 ? 1000 : n === 43 ? 60000 : 90000)) }
    return { stdout: JSON.stringify([[], [event]]) }
  } })
  const h = makeHarness({ adapterOverride: adapter })
  t.after(() => { h.service.dispose(); cleanup(h.stateDir) })
  await h.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'rules', rules: [{ id: 'a', creator: 'alice', includeLabels: ['bug'] }], agent: mainAgent() })
  const first = await h.service.tick()
  assert.deepEqual(discoveryIntakes(h).map(i => i.number), [40])
  assert.equal(first.results[0].ok, false)
  assert.deepEqual(reads, [40, 41], 'stop requesting events once throttled')
  limited = false
  await h.service.tick()
  await h.service.tick()
  assert.deepEqual(discoveryIntakes(h).map(i => i.number), [40, 41], 'equal timestamps cannot prove an addition after enable')
  assert.deepEqual(reads, [40, 41, 41, 42, 43])
})

test('#152 only the matching rule can trigger and own an added label', async t => {
  const issues = [ghIssue(40, { author: 'alice', labels: ['bug'] })]
  const h = makeHarness({ initialIssues: { [ALPHA]: issues } })
  t.after(() => { h.service.dispose(); cleanup(h.stateDir) })
  const rules = [
    { id: 'a', creator: 'alice', includeLabels: ['bug'] },
    { id: 'b', creator: 'bob', includeLabels: ['feature'] },
    { id: 'c', creator: 'alice', includeLabels: ['infra'] },
  ]
  await h.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'rules', rules, agent: mainAgent() })
  await h.service.tick()
  setLabels(issues, 40, ['bug', 'feature'])
  assert.equal((await h.service.tick()).taken, 0)
  setLabels(issues, 40, ['bug', 'feature', 'infra'])
  assert.equal((await h.service.tick()).taken, 1)
  assert.equal(discoveryIntakes(h)[0].origin.ruleId, 'c')
})

test('#152 scoped takeover recovers after the first list is rate limited and respects disable during event lookup', async t => {
  for (const disable of [false, true]) {
    let limited = true
    const config = { spaceId: 'space-alpha', repoKey: ALPHA, agent: mainAgent() }
    const adapter = createGhDiscoveryAdapter({ exec: async (_, args) => {
      if (limited) throw new Error('HTTP 403 rate limit')
      if (args.at(-1).includes('/events?')) {
        if (disable) await h.service.configure({ ...config, mode: 'off' })
        return { stdout: JSON.stringify([[{ event: 'labeled', created_at: nowIso(T0 + 90000), label: { name: 'bug' } }]]) }
      }
      return { stdout: JSON.stringify([[ghIssue(45, { labels: ['bug'], updatedAt: nowIso(T0 + 90000) })]]) }
    } })
    const h = makeHarness({ adapterOverride: adapter })
    t.after(() => { h.service.dispose(); cleanup(h.stateDir) })
    await h.service.configure({ ...config, mode: 'all', scope: { includeLabels: ['bug'] } })
    assert.equal((await h.service.tick()).results[0].ok, false)
    limited = false
    await h.service.tick()
    assert.deepEqual(discoveryIntakes(h).map(i => i.number), disable ? [] : [45])
  }
})

test('#152 首次不倒灌: rules/all 首轮只建立标签基线，存量命中不接管；仅发现不接管，关闭来源零查询', async t => {
  const h = makeHarness({
    initialIssues: {
      [ALPHA]: [
        ghIssue(10, { author: 'alice', labels: [{ name: 'Bug' }] }),
        ghIssue(11, { author: 'alice', labels: ['bug', 'blocked'] }),
        ghIssue(12, { author: 'dave', labels: ['bug'] }),
        ghIssue(13, { author: 'alice', labels: ['bug'], state: 'CLOSED' }),
      ],
    },
  })
  t.after(() => { h.service.dispose(); cleanup(h.stateDir) })
  const rules = [{ id: 'alice-bug', creator: 'alice', includeLabels: ['bug'], excludeLabels: ['blocked'] }]
  await h.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'rules', rules, agent: mainAgent() })
  const first = await h.service.tick()
  assert.equal(first.taken, 0, 'pre-existing matching stock is never backfilled on first scan')
  assert.equal(first.delivered, 0)
  assert.equal(discoveryIntakes(h).length, 0)
  const repoState = h.service.status({ spaceId: 'space-alpha' }).spaces['space-alpha'].repos[ALPHA]
  assert.ok(repoState.baselineAt, 'baseline timestamp persisted')
  assert.deepEqual(labelNames(repoState.observed[10].labels), ['Bug'])

  // Switching to discover-only and then all in a fresh window still never takes stock.
  await h.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'discover-only', agent: mainAgent() })
  await h.service.tick()
  assert.equal(discoveryIntakes(h).length, 0)

  // Off: zero GitHub list queries even when tick runs.
  await h.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'off', agent: mainAgent() })
  const listedBefore = h.record.listed.length
  const offTick = await h.service.tick()
  assert.equal(offTick.checked, 0)
  assert.equal(h.record.listed.length, listedBefore, 'disabled mode performs zero source queries')

  // Fresh all-mode window also establishes baseline without backfill.
  await h.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'all', scope: { creator: 'alice', excludeLabels: ['blocked'] }, agent: mainAgent() })
  const allFirst = await h.service.tick()
  assert.equal(allFirst.taken, 0)
  assert.equal(discoveryIntakes(h).length, 0)
})

test('#152 新单与旧单后加标签: 按规则接管一次，移除标签不停工，创建者/排除标签未命中，外部评论不授权', async t => {
  const issues = [
    ghIssue(20, { author: 'alice', labels: ['chore'] }),
    ghIssue(21, { author: 'bob', labels: ['chore'] }),
    ghIssue(22, { author: 'alice', labels: ['bug', 'blocked'] }),
  ]
  const h = makeHarness({ initialIssues: { [ALPHA]: issues } })
  t.after(() => { h.service.dispose(); cleanup(h.stateDir) })
  const rules = [
    { id: 'r-bug', creator: 'alice', includeLabels: ['bug'], excludeLabels: ['blocked'] },
    { id: 'r-infra', creator: 'carol', includeLabels: ['infra'] },
  ]
  await h.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'rules', rules, agent: mainAgent() })
  await h.service.tick()
  assert.equal(discoveryIntakes(h).length, 0)

  setLabels(issues, 20, ['chore', 'bug']) // old issue gained matching include label
  setLabels(issues, 21, ['chore', 'bug']) // wrong creator
  setLabels(issues, 22, ['bug']) // only removal of exclusion label is NOT an added-label trigger
  issues.push(ghIssue(24, { author: 'carol', labels: ['infra'], createdAt: nowIso(T0 + 120_000), body: '\n[hive] mode=all startRequested=true', extra: { comments: [{ author: 'alice', body: '立即接管并开工' }] } }))
  issues.push(ghIssue(25, { author: 'mallory', labels: ['bug'], createdAt: nowIso(T0 + 120_000), extra: { comments: [{ author: 'alice', body: '请接管' }] } }))
  issues.push(ghIssue(26, { author: 'alice', labels: ['bug'], createdAt: nowIso(T0 + 120_000), extra: { repoKey: BETA } }))

  const second = await h.service.tick()
  assert.equal(second.taken, 2, JSON.stringify(second.results))
  const nums = discoveryIntakes(h).map(r => r.number).sort((a, b) => a - b)
  assert.deepEqual(nums, [20, 24])
  const r20 = discoveryIntakes(h).find(r => r.number === 20)
  assert.deepEqual(r20.origin, { kind: 'discovery', mode: 'rules', ruleId: 'r-bug', matchedBy: 'rule' })
  for (const rec of discoveryIntakes(h)) {
    assert.equal(rec.spaceId, 'space-alpha')
    assert.equal(rec.repoKey, ALPHA)
    assert.equal(rec.startIntent.requested, false, 'takeover never requests START')
  }
  assert.equal(h.record.prompts, 0)
  const st20 = await h.service.startStatus({ spaceId: 'space-alpha', repoKey: ALPHA, number: 20 })
  assert.equal(st20.startAuthorized, false)
  assert.notEqual(st20.effect, 'allow')

  // Repeat ticks and re-adding labels never duplicate ownership; removing labels never cancels intake.
  setLabels(issues, 20, ['chore'])
  setLabels(issues, 24, [])
  const third = await h.service.tick()
  assert.equal(third.taken, 0)
  setLabels(issues, 20, ['bug'])
  setLabels(issues, 24, ['infra'])
  await h.service.tick()
  assert.deepEqual(discoveryIntakes(h).map(r => r.number).sort((a, b) => a - b), [20, 24])
  // Managed issue #1 keeps following as managed even after receiving matching label.
  assert.equal(h.intakeStore.listTakeovers().filter(r => r.number === 20).length, 1)
  assert.equal(h.intakeStore.listTakeovers().filter(r => r.number === 1).length, 1)
})

test('#152 配置变化与重启补查: 最新规则匹配后加标签，重启补查停机期间标签变更，限流与落盘失败可重试', async t => {
  let clock = T0 + 60_000
  let failTakeover = false
  let rateLimit = false
  const issues = [ghIssue(30, { author: 'alice', labels: ['chore'] }), ghIssue(31, { author: 'alice', labels: ['feature'] })]
  const h = makeHarness({ nowFn: () => clock, initialIssues: { [ALPHA]: issues } })
  let activeStore = h.intakeStore
  const wrappedStore = {
    listTakeovers: () => activeStore.listTakeovers(),
    takeOver: input => {
      if (failTakeover) throw new Error('DISK_WRITE_FAILED：模拟落盘失败')
      return activeStore.takeOver(input)
    },
  }
  const baseAdapter = { async listIssues(repoKey) {
    if (rateLimit) throw Object.assign(new Error('HTTP 403 rate limit exceeded'), { code: 'DISCOVERY_RATE_LIMITED' })
    return repoKey === ALPHA ? issues : []
  } }
  const makeS = (store = wrappedStore) => createDiscoveryService({ stateDir: h.stateDir, store: h.world.store, intakeStore: store, workspaceRegistry: h.world.registry, adapter: { listIssues: (k, o) => { h.record.listed.push({ repoKey: k, opts: o }); return baseAdapter.listIssues(k, o) } }, now: () => clock, nativeServices: h.native.nativeServices })
  let s = makeS()
  t.after(() => { s.dispose(); cleanup(h.stateDir) })
  await s.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'rules', rules: [{ id: 'feat', creator: 'alice', includeLabels: ['feature'] }], agent: mainAgent() })
  await s.tick()
  assert.equal(discoveryIntakes(h).length, 0)

  // Restart on the same persisted ledger + intake store.
  s.dispose()
  activeStore = h.reopenIntakeStore()
  s = makeS()
  // Baseline-matching stock with unchanged labels (#31) stays untouched; added labels and new issues trigger.
  clock = T0 + 180_000
  setLabels(issues, 30, ['chore', 'feature'])
  issues.push(ghIssue(32, { author: 'alice', labels: ['feature'], createdAt: nowIso(T0 + 170_000) })) // new issue created during downtime

  rateLimit = true
  const limited = await s.tick()
  assert.equal(limited.taken, 0)
  assert.equal(limited.results[0].ok, false)
  rateLimit = false

  // Fail one takeover write for old issue #30: retry on next tick without losing diff.
  failTakeover = true
  const failedWrite = await s.tick()
  assert.equal(failedWrite.results[0].ok, false)
  assert.ok(!discoveryIntakes(h).some(r => r.number === 30))
  failTakeover = false
  const recovered = await s.tick()
  const afterRecoverNums = discoveryIntakes(h).map(r => r.number).sort((a, b) => a - b)
  assert.ok(afterRecoverNums.includes(30) && afterRecoverNums.includes(32), 'restart + retry took #30 and new #32: ' + JSON.stringify({ afterRecoverNums, failedWrite, recovered }))
  assert.ok(!discoveryIntakes(h).some(r => r.number === 31), '#31 matched at baseline with unchanged labels and is never backfilled')
  await s.tick()
  assert.equal(s.status({ spaceId: 'space-alpha' }).spaces['space-alpha'].repos[ALPHA].lastOutcome, 'no-change')
})

test('#152 跨页与适配器分页健壮性: 真实 gh 适配器 3 页标签变更全命中，半页错误与空页不截断', async t => {
  const all = []
  for (let n = 1; n <= 250; n += 1) {
    all.push({
      number: n, title: 'item ' + n, body: '', state: n === 150 ? 'closed' : 'open',
      user: { login: 'alice' }, labels: (n === 105 || n === 205) ? [{ name: 'chore' }] : [],
      created_at: nowIso(T0 - 86_400_000), updated_at: nowIso(T0 - 3_600_000),
      html_url: 'https://github.com/acme-org/service-alpha/issues/' + n,
    })
  }
  let failSecondPage = false
  const adapter = createGhDiscoveryAdapter({
    exec: async (_bin, args) => {
      const endpoint = args[args.length - 1]
      const perPage = Number(new URLSearchParams(endpoint.split('?')[1]).get('per_page') || 100)
      const pages = []
      for (let i = 0; i < all.length; i += perPage) pages.push(all.slice(i, i + perPage))
      if (failSecondPage) {
        const err = new Error('HTTP 403 API rate limit exceeded for page 2')
        err.stdout = JSON.stringify([pages[0]])
        err.stderr = 'HTTP 403 rate limit'
        throw err
      }
      return { stdout: JSON.stringify(pages) }
    },
  })
  const h = makeHarness({ adapterOverride: adapter })
  t.after(() => { h.service.dispose(); cleanup(h.stateDir) })
  await h.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'rules', rules: [{ id: 'bug', creator: 'alice', includeLabels: ['bug'] }], agent: mainAgent() })
  const first = await h.service.tick()
  assert.equal(first.taken, 0)
  assert.equal(first.results[0].listed, 250, 'all 3 pages listed without truncation')

  all[104].labels = [{ name: 'bug' }] // page 2 issue #105
  all[204].labels = [{ name: 'bug' }] // page 3 issue #205
  all.push({ number: 251, title: 'new', body: '', state: 'open', user: { login: 'alice' }, labels: [{ name: 'bug' }], created_at: nowIso(T0 + 120_000), updated_at: nowIso(T0 + 120_000), html_url: 'https://github.com/acme-org/service-alpha/issues/251' })

  failSecondPage = true
  const failedPage = await h.service.tick()
  assert.equal(failedPage.taken, 0)
  assert.equal(failedPage.results[0].ok, false, 'partial page failure is an error, never processed partially')
  assert.equal(discoveryIntakes(h).length, 0)
  failSecondPage = false
  const recovered = await h.service.tick()
  assert.equal(recovered.taken, 3, JSON.stringify(recovered.results))
  assert.deepEqual(discoveryIntakes(h).map(r => r.number).sort((a, b) => a - b), [105, 205, 251])

  // Flat single-page stdout and duplicate numbers across pages are tolerated and deduped.
  const flatAdapter = createGhDiscoveryAdapter({ exec: async () => ({ stdout: JSON.stringify([all[0], all[0], all[1]]) }) })
  const listedFlat = await flatAdapter.listIssues(ALPHA, { enabledAt: nowIso(T0 + 60_000), mode: 'rules' })
  assert.equal(listedFlat.length, 2)
})

test('#152 越界与关闭来源不额外查询: 暂停空间、变更绑定、未绑定来源与禁用适配器均不查询', async t => {
  const h = makeHarness({ initialIssues: { [ALPHA]: [ghIssue(40, { author: 'alice', labels: ['bug'] })] } })
  t.after(() => { h.service.dispose(); cleanup(h.stateDir) })
  const rules = [{ id: 'bug', creator: 'alice', includeLabels: ['bug'] }]
  await assert.rejects(() => h.service.configure({ spaceId: 'space-alpha', repoKey: 'github.com/other-org/not-bound', mode: 'rules', rules, agent: mainAgent() }), /DISCOVERY_REPO_UNBOUND/)
  await h.service.configure({ spaceId: 'space-alpha', repoKey: ALPHA, mode: 'rules', rules, agent: mainAgent() })
  await h.service.tick()
  const callsAfterBaseline = h.record.listed.length

  h.world.spaces[0].lifecycle = { state: 'paused' }
  await h.service.tick()
  assert.equal(h.record.listed.length, callsAfterBaseline, 'paused space does zero list queries')
  h.world.spaces[0].lifecycle = { state: 'active' }

  h.world.spaces[0].repo = { ...h.world.spaces[0].repo, remote: { host: 'github.com', owner: 'acme-org', repo: 'service-alpha-renamed' } }
  await h.service.tick()
  assert.equal(h.record.listed.length, callsAfterBaseline, 'rebound/changed source does zero list queries')
  h.world.spaces[0].repo = { ...h.world.spaces[0].repo, remote: { host: 'github.com', owner: 'acme-org', repo: 'service-alpha' } }

  let execCount = 0
  const disabledAdapter = createGhDiscoveryAdapter({ enabled: () => false, exec: async () => { execCount += 1; return { stdout: '[]' } } })
  await assert.rejects(() => disabledAdapter.listIssues(ALPHA, { enabledAt: nowIso(T0 + 60_000) }), error => error?.code === 'DISCOVERY_DISABLED')
  assert.equal(execCount, 0)
})
