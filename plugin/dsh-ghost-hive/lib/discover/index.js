// #103: per-repo discover-only notifications.
// This module is deliberately independent from takeover/start/execution: it
// reads issue lists, records stable notice ids, and injects non-waking native
// notices. It never calls prompt, creates takeovers, or changes user config
// outside its own discovery.json ledger.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveManagerSession, nativeNoticeExists, attemptNoticeDelivery } from '../reminders.js'
import { resolveRepository, repositoryKey } from '../multi-repo.js'
import { majorFactsOf } from '../events.js'

export const DISCOVERY_LEDGER_VERSION = 1
export const DISCOVERY_FILE = 'discovery.json'
export const DISCOVERY_PREFIX = '[HIVE-DISCOVERY] '
export const DISCOVERY_SOURCE_KIND = 'hive-discovery'
const MAX_UNAVAILABLE_ATTEMPTS = 5
const NEGATION_RE = /(?:不(?:要|用|为|开启|启用|打开|开放|关闭|停用)|勿|暂不|先不|别\s*(?:为|替|开|启|打))/
const DISCUSSION_RE = /(?:讨论|商量|要不要|是否应该|建议|认为|听说|他说|她说|转告|考虑|\?|？)/

function nowIso(now) { return new Date(now()).toISOString() }
function discoveryId(spaceId, repoKey, number) { return `discovery:${spaceId}:${repoKey}#${number}` }
function blankDocument() { return { version: DISCOVERY_LEDGER_VERSION, spaces: {}, notices: [] } }

function validateDocument(raw) {
  if (!raw || raw.version !== DISCOVERY_LEDGER_VERSION || typeof raw.spaces !== 'object' || raw.spaces === null || Array.isArray(raw.spaces) || !Array.isArray(raw.notices)) {
    throw new Error('dsh-ghost-hive: unsupported discovery ledger format')
  }
  return raw
}

export function matchDiscoveryInstruction({ spaces = [] } = {}) {
  return ({ userText, spaceId, repoKey } = {}) => {
    const text = typeof userText === 'string' ? userText.trim() : ''
    if (!text || DISCUSSION_RE.test(text) || NEGATION_RE.test(text)) return null
    if (!/(?:仅发现|只发现|发现通知|discover)/i.test(text)) return null
    const enable = /(?:启用|开启|打开|开放|enable|turn\s+on)/i.test(text)
    const disable = /(?:关闭|停用|禁用|关掉|disable|turn\s+off)/i.test(text)
    if (enable === disable) return null
    const space = spaces.find(item => item?.id === spaceId)
    if (!space) return null
    if (!(text.includes(space.id) || (typeof space.name === 'string' && space.name !== '' && text.includes(space.name)))) return null
    let binding
    try { binding = resolveRepository(space, repoKey) } catch { return null }
    const key = repositoryKey(binding)
    const remote = binding.remote?.owner && binding.remote?.repo ? `${binding.remote.owner}/${binding.remote.repo}` : null
    const mentioned = [key, remote].filter(Boolean).some(token => text.toLowerCase().includes(token.toLowerCase()))
    if (!mentioned) return null
    return { enabled: enable, spaceId, repoKey: key }
  }
}

export function discoveryEvents(document = {}) {
  const notices = Array.isArray(document?.notices) ? document.notices : []
  const seen = new Set()
  const events = []
  for (const notice of notices) {
    if (!notice || notice.status !== 'delivered' || typeof notice.id !== 'string' || notice.id === '' || seen.has(notice.id)) continue
    seen.add(notice.id)
    const issueKey = String(notice.repoKey) + '#' + Number(notice.number)
    const event = {
      id: notice.id,
      at: notice.deliveredAt ?? notice.createdAt ?? null,
      lane: 'major',
      type: 'discovered-issue',
      issueKey,
      repoKey: notice.repoKey,
      number: Number(notice.number),
      spaceId: notice.spaceId ?? null,
      spaceName: notice.spaceName ?? null,
      title: notice.title ?? issueKey,
      url: notice.url ?? null,
      sessionId: notice.sessionId ?? null,
      model: null,
      text: `发现外部新单 ${issueKey}：${notice.title ?? ''}（仅发现通知，未接管、未开工）`,
      evidence: { noticeId: notice.id, createdAt: notice.createdAt ?? null, discoveredAt: notice.deliveredAt ?? null, mode: 'discover-only' },
    }
    event.major = majorFactsOf(event)
    events.push(event)
  }
  return events
}

function spaceIsActive(space) {
  if (!space) return false
  const lifecycle = space.lifecycle?.state ?? 'active'
  return lifecycle === 'active'
}

export function createDiscoveryService({ stateDir, store, intakeStore, workspaceRegistry = null, adapter = null, now = () => Date.now(), nativeServices = () => ({}) } = {}) {
  if (typeof stateDir !== 'string' || stateDir === '') throw new Error('dsh-ghost-hive: discovery requires a state directory')
  if (!store || typeof store.listSpaces !== 'function' || typeof store.getSpace !== 'function') throw new Error('dsh-ghost-hive: discovery requires the hive store')
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new Error('dsh-ghost-hive: discovery requires the intake store')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const filePath = path.join(stateDir, DISCOVERY_FILE)
  let document = fs.existsSync(filePath) ? validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8'))) : blankDocument()
  const state = { epoch: 0, disposed: false, activeTick: null, inFlight: new Set() }

  function persist() {
    const temp = filePath + '.' + process.pid + '.' + randomUUID() + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  if (!fs.existsSync(filePath)) persist()

  function intakes() { return intakeStore.listTakeovers() ?? [] }
  function configOf(spaceId, repoKey) { return document.spaces?.[spaceId]?.repos?.[repoKey] ?? null }
  function boundRepository(space, repoKey) {
    if (!space) return null
    try {
      const binding = resolveRepository(space, repoKey)
      return repositoryKey(binding) === repoKey ? binding : null
    } catch { return null }
  }
  function authorizedSession(spaceId, agent) {
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('DISCOVERY_NOT_AUTHORIZED：当前会话不是该空间已登记的授权主会话。')
    const check = resolveManagerSession({ spaceId, mainSessionId: sessionId }, intakes(), { store, workspaceRegistry })
    if (!check.ok) throw new Error('DISCOVERY_NOT_AUTHORIZED：当前会话不是该空间已登记的授权主会话。')
    return sessionId
  }

  function resolveBound(space, repoKey) {
    if (!space) throw new Error('DISCOVERY_SPACE_NOT_FOUND：空间不存在。')
    let binding
    try { binding = resolveRepository(space, repoKey) } catch (error) { throw new Error('DISCOVERY_REPO_UNBOUND：' + String(error?.message ?? error)) }
    return { binding, key: repositoryKey(binding) }
  }

  async function configure({ spaceId, repoKey, enabled, agent } = {}) {
    if (state.disposed) throw new Error('DISCOVERY_DISPOSED')
    if (typeof enabled !== 'boolean') throw new Error('DISCOVERY_INVALID_ENABLED：enabled 必须是布尔值。')
    const space = store.getSpace(spaceId)
    const sessionId = authorizedSession(spaceId, agent)
    const { binding, key } = resolveBound(space, repoKey)
    const existing = configOf(spaceId, key)
    if (!enabled && existing === null) throw new Error('DISCOVERY_NOT_ENABLED：该仓库尚未启用仅发现通知。')
    const at = nowIso(now)
    const opensWindow = existing === null || (enabled === true && existing.enabled !== true)
    const next = opensWindow
      ? { enabled: true, enabledAt: at, windowId: randomUUID(), workspaceId: binding.workspaceId, updatedAt: at, configuredBy: sessionId }
      : { ...existing, enabled, windowId: existing.windowId ?? randomUUID(), enabledAt: existing.enabledAt ?? at, workspaceId: binding.workspaceId, updatedAt: at, configuredBy: sessionId }
    document.spaces[spaceId] ??= { repos: {} }
    document.spaces[spaceId].repos[key] = next
    document.spaces[spaceId].updatedAt = at
    persist()
    return { spaceId, repoKey: key, displayRepository: binding.remote ? `${binding.remote.owner}/${binding.remote.repo}` : key, ...next }
  }

  function status({ spaceId } = {}) {
    const spaces = spaceId === undefined ? document.spaces : (document.spaces[spaceId] === undefined ? {} : { [spaceId]: document.spaces[spaceId] })
    const notices = spaceId === undefined ? document.notices : document.notices.filter(notice => notice.spaceId === spaceId)
    return { version: DISCOVERY_LEDGER_VERSION, spaces: structuredClone(spaces), notices: structuredClone(notices) }
  }

  function statusForViewer({ allowedSpaceIds = [] } = {}) {
    const allowed = allowedSpaceIds instanceof Set ? allowedSpaceIds : new Set(allowedSpaceIds)
    const spaces = Object.fromEntries(Object.entries(document.spaces).filter(([id]) => allowed.has(id)))
    const notices = document.notices.filter(notice => allowed.has(notice.spaceId))
    return { version: DISCOVERY_LEDGER_VERSION, spaces: structuredClone(spaces), notices: structuredClone(notices) }
  }

  function scanEligibility(spaceId, repoKey, capturedEntry, epoch) {
    if (state.disposed || state.epoch !== epoch) return { ok: false, stale: true, reason: '服务或数据代次已变化' }
    const entry = configOf(spaceId, repoKey)
    if (!entry?.enabled) return { ok: false, stale: true, reason: '发现开关已关闭' }
    if (!capturedEntry?.windowId || entry.windowId !== capturedEntry.windowId) return { ok: false, stale: true, reason: '发现启用窗口已更替' }
    const space = store.getSpace(spaceId)
    if (!space) return { ok: false, stale: true, reason: '空间已移除或解绑' }
    if (!spaceIsActive(space)) return { ok: false, stale: true, reason: '空间已暂停或归档' }
    const binding = boundRepository(space, repoKey)
    if (!binding || (entry.workspaceId && binding.workspaceId !== entry.workspaceId)) return { ok: false, stale: true, reason: '来源仓库已解绑或绑定已变化' }
    return { ok: true, entry, space, binding }
  }

  function deliveryEligibility(notice) {
    if (state.disposed) return { ok: false, status: 'cancelled-disposed', reason: '服务已卸载' }
    const space = store.getSpace(notice.spaceId)
    if (!space) return { ok: false, status: 'cancelled-unbound', reason: '空间已移除或解绑' }
    if (!spaceIsActive(space)) return { ok: false, status: 'cancelled-paused', reason: '空间已暂停或归档' }
    const binding = boundRepository(space, notice.repoKey)
    if (!binding) return { ok: false, status: 'cancelled-unbound', reason: '来源仓库已解绑' }
    if (notice.workspaceId && binding.workspaceId !== notice.workspaceId) return { ok: false, status: 'cancelled-unbound', reason: '来源绑定工作区已变化' }
    const entry = configOf(notice.spaceId, notice.repoKey)
    if (!entry?.enabled) return { ok: false, status: 'cancelled-disabled', reason: '发现开关已关闭' }
    if (entry.workspaceId && binding.workspaceId !== entry.workspaceId) return { ok: false, status: 'cancelled-unbound', reason: '来源绑定已变化' }
    if (!entry.windowId || notice.windowId !== entry.windowId) return { ok: false, status: 'cancelled-window-changed', reason: '旧启用窗口的请求已失效' }
    if (!Number.isFinite(Date.parse(entry.enabledAt)) || !Number.isFinite(Date.parse(notice.createdAt)) || Date.parse(notice.createdAt) <= Date.parse(entry.enabledAt)) return { ok: false, status: 'cancelled-window-changed', reason: '该单不在当前启用窗口内' }
    const currentIntakes = intakes()
    const mains = new Set(currentIntakes.filter(item => item?.spaceId === notice.spaceId && typeof item.mainSessionId === 'string' && item.mainSessionId !== '').map(item => item.mainSessionId))
    if (mains.size === 0) return { ok: false, status: 'unavailable', reason: '空间没有已登记的主会话' }
    if (!mains.has(notice.sessionId)) return { ok: false, status: 'cancelled-manager-changed', reason: '主管会话已更替，旧请求不再投递' }
    if (mains.size > 1) return { ok: false, status: 'unavailable', reason: '空间主会话登记不唯一' }
    if (currentIntakes.some(item => item?.repoKey === notice.repoKey && Number(item?.number) === Number(notice.number))) return { ok: false, status: 'cancelled-managed', reason: '工单已被接管，不再作为外部新单通知' }
    const check = resolveManagerSession({ spaceId: notice.spaceId, mainSessionId: notice.sessionId }, currentIntakes, { store, workspaceRegistry })
    if (!check.ok) return { ok: false, status: 'unavailable', reason: String(check.reason) }
    return { ok: true, sessionId: notice.sessionId }
  }

  function isEligibleForInject(notice, epoch, sessionId) {
    if (state.disposed || state.epoch !== epoch || !document.notices.includes(notice) || notice.status !== 'sending') return false
    const current = deliveryEligibility(notice)
    return current.ok && current.sessionId === sessionId
  }

  async function reconcileSending(epoch) {
    const native = nativeServices() ?? {}
    let changed = false
    for (const notice of [...document.notices]) {
      if (notice.status !== 'sending' || state.inFlight.has(notice)) continue
      const found = await nativeNoticeExists(notice.sessionId, notice.id, { prefix: DISCOVERY_PREFIX, sourceKind: DISCOVERY_SOURCE_KIND, idField: 'noticeId', sessionController: native.sessionController ?? null })
      if (state.disposed || state.epoch !== epoch || !document.notices.includes(notice) || notice.status !== 'sending') return
      if (found === true) {
        notice.status = 'delivered'
        notice.deliveredAt = notice.deliveredAt ?? nowIso(now)
        notice.lastError = null
      } else {
        notice.status = 'pending'
        notice.lastError = '发送回执未知；已根据恢复核对重新安排投递'
      }
      changed = true
    }
    if (changed && !state.disposed && state.epoch === epoch) persist()
  }

  async function deliverPending(epoch) {
    const native = nativeServices() ?? {}
    let delivered = 0
    for (const notice of [...document.notices]) {
      if (state.disposed || state.epoch !== epoch) break
      if (!document.notices.includes(notice)) continue
      if (notice.status !== 'pending' && notice.status !== 'unavailable' && notice.status !== 'unsupported') continue
      if ((notice.status === 'unavailable' || notice.status === 'unsupported') && (notice.attempts ?? 0) >= MAX_UNAVAILABLE_ATTEMPTS) continue
      const eligible = deliveryEligibility(notice)
      if (!eligible.ok) {
        if (eligible.status === 'unavailable') {
          notice.status = 'unavailable'
          notice.attempts = (notice.attempts ?? 0) + 1
        } else {
          notice.status = eligible.status
        }
        notice.lastError = eligible.reason
        persist()
        continue
      }
      const sessionId = eligible.sessionId
      const payload = { noticeId: notice.id, text: `发现外部新单 ${notice.repoKey}#${notice.number}：${notice.title}。仅发现通知，未接管、未开工。`, repoKey: notice.repoKey, issueKey: notice.repoKey + '#' + notice.number, number: notice.number, title: notice.title, url: notice.url, spaceId: notice.spaceId }
      const envelope = DISCOVERY_PREFIX + JSON.stringify(payload)
      const summary = `发现外部新单 ${notice.repoKey}#${notice.number}：${notice.title}（仅发现通知，未接管或开工）`
      notice.status = 'sending'
      notice.attempts = (notice.attempts ?? 0) + 1
      notice.lastAttemptAt = nowIso(now)
      state.inFlight.add(notice)
      persist()
      const result = await attemptNoticeDelivery({
        sessionId, envelope, summary, agents: native.agents ?? null, sessionController: native.sessionController ?? null,
        sourceKind: DISCOVERY_SOURCE_KIND, canInject: () => isEligibleForInject(notice, epoch, sessionId),
      })
      state.inFlight.delete(notice)
      if (state.disposed) break
      if (state.epoch !== epoch || !document.notices.includes(notice)) break
      if (result.status === 'delivered') {
        notice.status = 'delivered'
        notice.deliveredAt = nowIso(now)
        notice.lastError = null
        delivered += 1
      } else if (result.status === 'cancelled-disabled') {
        const after = deliveryEligibility(notice)
        notice.status = after.ok ? 'cancelled-disabled' : after.status
        notice.lastError = after.ok ? (result.error ?? '投递前复核未通过') : after.reason
      } else {
        notice.status = result.status === 'pending' || result.status === 'unsupported' || result.status === 'unavailable' ? result.status : 'unavailable'
        notice.lastError = result.error ?? null
      }
      persist()
    }
    return delivered
  }

  async function tick() {
    if (state.disposed) return { checked: 0, discovered: 0, delivered: 0, results: [] }
    if (state.activeTick !== null) return state.activeTick
    const epoch = state.epoch
    const stale = () => state.disposed || state.epoch !== epoch
    const promise = (async () => {
      let checked = 0
      let discovered = 0
      const results = []
      await reconcileSending(epoch)
      if (stale()) return { checked, discovered, delivered: 0, results }
      for (const [spaceId, spaceConfig] of Object.entries(document.spaces)) {
        if (stale()) return { checked, discovered, delivered: 0, results }
        const spaceAtStart = store.getSpace(spaceId)
        if (!spaceAtStart || !spaceIsActive(spaceAtStart)) continue
        for (const [repoKey, capturedEntry] of Object.entries(spaceConfig.repos ?? {})) {
          if (stale()) return { checked, discovered, delivered: 0, results }
          if (capturedEntry?.enabled !== true) continue
          const before = scanEligibility(spaceId, repoKey, capturedEntry, epoch)
          if (!before.ok) {
            if (!before.stale && configOf(spaceId, repoKey)?.windowId === capturedEntry.windowId) {
              const entry = configOf(spaceId, repoKey)
              entry.lastOutcome = 'unbound'
              entry.lastError = 'DISCOVERY_REPO_UNBOUND：来源已不再绑定到该空间，跳过'
            }
            results.push({ spaceId, repoKey, ok: false, error: before.reason })
            continue
          }
          checked += 1
          if (!adapter || typeof adapter.listIssues !== 'function') {
            before.entry.lastError = 'DISCOVERY_ADAPTER_UNAVAILABLE：GitHub 轮询不可用'
            results.push({ spaceId, repoKey, ok: false, error: before.entry.lastError })
            continue
          }
          let issues
          try {
            issues = await adapter.listIssues(repoKey, { spaceId, enabledAt: before.entry.enabledAt })
          } catch (error) {
            if (stale()) return { checked, discovered, delivered: 0, results }
            const afterError = scanEligibility(spaceId, repoKey, capturedEntry, epoch)
            if (!afterError.ok) { results.push({ spaceId, repoKey, ok: false, stale: true, error: afterError.reason }); continue }
            const message = String(error?.message ?? error).slice(0, 500)
            afterError.entry.lastError = message
            afterError.entry.lastOutcome = error?.code === 'DISCOVERY_RATE_LIMITED' ? 'rate-limited' : 'error'
            afterError.entry.lastScannedAt = nowIso(now)
            results.push({ spaceId, repoKey, ok: false, error: message })
            continue
          }
          if (stale()) return { checked, discovered, delivered: 0, results }
          const after = scanEligibility(spaceId, repoKey, capturedEntry, epoch)
          if (!after.ok) { results.push({ spaceId, repoKey, ok: false, stale: true, error: after.reason }); continue }
          if (!Array.isArray(issues)) issues = []
          const enabledAtMs = Date.parse(after.entry.enabledAt)
          const knownIntakes = intakes()
          let added = 0
          for (const issue of issues) {
            const number = Number(issue?.number)
            if (!Number.isSafeInteger(number) || number <= 0) continue
            const createdAtMs = Date.parse(issue?.createdAt)
            if (!Number.isFinite(enabledAtMs) || !Number.isFinite(createdAtMs) || createdAtMs <= enabledAtMs) continue
            if (issue.state && String(issue.state).toLowerCase() !== 'open') continue
            if (knownIntakes.some(intake => intake?.repoKey === repoKey && Number(intake?.number) === number)) continue
            const id = discoveryId(spaceId, repoKey, number)
            if (document.notices.some(notice => notice.id === id)) continue
            document.notices.push({ id, spaceId, spaceName: after.space.name ?? null, repoKey, number, title: String(issue.title ?? ''), url: typeof issue.url === 'string' ? issue.url : null, createdAt: new Date(createdAtMs).toISOString(), discoveredAt: nowIso(now), status: 'pending', sessionId: after.entry.configuredBy, attempts: 0, lastError: null, windowId: after.entry.windowId, workspaceId: after.binding.workspaceId })
            added += 1
            discovered += 1
          }
          after.entry.lastScannedAt = nowIso(now)
          after.entry.lastOutcome = added > 0 ? 'new' : 'no-change'
          after.entry.lastError = null
          results.push({ spaceId, repoKey, ok: true, listed: issues.length, added })
        }
      }
      if (stale()) return { checked, discovered, delivered: 0, results }
      persist()
      const delivered = await deliverPending(epoch)
      return { checked, discovered, delivered, results }
    })()
    state.activeTick = promise
    try { return await promise } finally { if (state.activeTick === promise) state.activeTick = null }
  }

  function clearAll() {
    state.epoch += 1
    state.activeTick = null
    state.inFlight.clear()
    document = blankDocument()
    persist()
  }

  function dispose() {
    if (state.disposed) return
    state.disposed = true
    state.activeTick = null
    let changed = false
    for (const notice of document.notices) {
      if (!state.inFlight.has(notice)) continue
      notice.status = 'cancelled-disposed'
      notice.lastError = '服务已卸载，取消在途通知'
      changed = true
    }
    state.inFlight.clear()
    if (changed) persist()
  }

  function inboxSnapshot({ allowedSpaceIds = [] } = {}) {
    return statusForViewer({ allowedSpaceIds })
  }
  return { configure, tick, status, statusForViewer, inboxSnapshot, clearAll, dispose }
}

export { createGhDiscoveryAdapter } from './gh.js'
export function startDiscoveryLoop(service, { intervalMs = 60_000 } = {}) {
  if (!service || typeof service.tick !== 'function') throw new Error('discovery loop requires a discovery service')
  const period = Number.isFinite(intervalMs) && intervalMs > 0 ? Math.max(10, intervalMs) : 60_000
  const timer = setInterval(() => { service.tick().catch(() => {}) }, period)
  timer.unref?.()
  return { intervalMs: period, stop() { clearInterval(timer) } }
}
export default createDiscoveryService
