// Deterministic ready-queue ordering for Ghost Hive (T20a). All Hive spaces share one
// queue. Ordering is pure: the same entries always produce the same order and reasons,
// and no model is consulted. A task whose dependencies are not satisfied is never queued.

function finiteNumber(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function readyEpoch(value) {
  const time = Date.parse(String(value ?? ''))
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time
}

function compareText(left, right) {
  const a = String(left ?? '\uffff')
  const b = String(right ?? '\uffff')
  if (a === b) return 0
  return a < b ? -1 : 1
}

function compareDescending(left, right) {
  if (left === right) return 0
  return left > right ? -1 : 1
}

const CRITERIA = [
  {
    id: 'manualPriority',
    label: '人工优先级',
    compare: (a, b) => compareDescending(finiteNumber(a.manualPriority), finiteNumber(b.manualPriority)),
    reason: (a, b) => `人工优先级 ${finiteNumber(a.manualPriority)} 高于 ${finiteNumber(b.manualPriority)}`,
  },
  {
    id: 'unlockCount',
    label: '可解锁数量',
    compare: (a, b) => compareDescending(finiteNumber(a.unlockCount), finiteNumber(b.unlockCount)),
    reason: (a, b) => `可解锁工单 ${finiteNumber(a.unlockCount)} 多于 ${finiteNumber(b.unlockCount)}（仅计已纳入且只差本前置的等待项）`,
  },
  {
    id: 'resume',
    label: '续做优先',
    compare: (a, b) => (Boolean(a.resume) === Boolean(b.resume) ? 0 : Boolean(a.resume) ? -1 : 1),
    reason: () => '续做项优先于新单',
  },
  {
    id: 'readyAt',
    label: '就绪时间',
    compare: (a, b) => {
      const left = readyEpoch(a.readyAt)
      const right = readyEpoch(b.readyAt)
      if (left === right) return 0
      return left < right ? -1 : 1
    },
    reason: (a, b) => {
      const left = readyEpoch(a.readyAt)
      const right = readyEpoch(b.readyAt)
      if (left === Number.POSITIVE_INFINITY) return '就绪时间均未知，进入下一级比较'
      if (right === Number.POSITIVE_INFINITY) return `就绪时间 ${a.readyAt} 已知，早于未知项`
      return `就绪时间更早（${a.readyAt} 早于 ${b.readyAt}）`
    },
  },
  {
    id: 'repoKey',
    label: '完整仓库标识',
    compare: (a, b) => compareText(a.repoKey, b.repoKey),
    reason: (a, b) => `完整仓库标识 ${a.repoKey ?? '未知'} 排在 ${b.repoKey ?? '未知'} 之前`,
  },
  {
    id: 'number',
    label: 'Issue 编号',
    compare: (a, b) => {
      const left = Number.isSafeInteger(a.number) ? a.number : Number.MAX_SAFE_INTEGER
      const right = Number.isSafeInteger(b.number) ? b.number : Number.MAX_SAFE_INTEGER
      if (left === right) return 0
      return left < right ? -1 : 1
    },
    reason: (a, b) => `同一仓库按 Issue 编号 ${a.number ?? '未知'} 排在 ${b.number ?? '未知'} 之前`,
  },
]

/** Lexicographic comparison: manual priority, unlockables, resume, ready time, repo, number. */
export function compareQueueEntries(left, right) {
  for (const criterion of CRITERIA) {
    const result = criterion.compare(left ?? {}, right ?? {})
    if (result !== 0) return result
  }
  return compareText(left?.key, right?.key)
}

/** Explain the first criterion that separates two entries. */
export function explainOrder(previous, current) {
  for (const criterion of CRITERIA) {
    if (criterion.compare(previous ?? {}, current ?? {}) !== 0) {
      return { criterion: criterion.id, label: criterion.label, text: criterion.reason(previous ?? {}, current ?? {}) }
    }
  }
  return { criterion: 'identical', label: '所有排序键相同', text: '所有排序键相同，保持输入顺序' }
}

/**
 * Order ready entries and attach rank plus the reason for each position.
 * Entries with ready !== true are not part of the queue.
 */
export function orderReadyQueue(entries) {
  const ready = (Array.isArray(entries) ? entries : []).filter(entry => entry?.ready === true)
  const sorted = ready.slice().sort(compareQueueEntries)
  return sorted.map((entry, index) => ({
    ...entry,
    rank: index + 1,
    reason: index === 0
      ? { criterion: 'head', label: '队首', text: '队首：没有更高顺位项' }
      : explainOrder(sorted[index - 1], entry),
  }))
}

/**
 * Unresolved prerequisites of one plan item.
 * A dependency with no recorded detail is conservatively unresolved.
 */
function unresolvedDependencies(item) {
  const statuses = new Map((item.dependencyDetails ?? []).filter(detail => detail?.key).map(detail => [detail.key, detail.status]))
  return [...new Set(item.dependencies ?? [])].filter(dependency => dependency && statuses.get(dependency) !== 'ready')
}

/**
 * Count downstream tasks that completing each task would actually unblock.
 * Only included, still-waiting items with exactly one unresolved prerequisite count;
 * already-ready items, cancelled items and items behind another prerequisite do not.
 */
export function countEffectiveUnlockables(items) {
  const counts = new Map()
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.key || item.included === false || item.cancelled === true) continue
    if (item.executableScope === 'ready' || item.summary === true || item.role === 'summary') continue
    if ((item.dependenciesMissing?.length ?? 0) > 0) continue
    const unresolved = unresolvedDependencies(item)
    if (unresolved.length !== 1) continue
    counts.set(unresolved[0], (counts.get(unresolved[0]) ?? 0) + 1)
  }
  return counts
}

/**
 * Build the shared ready queue from persisted intake records.
 * Saved plan items are authoritative for items covered by a plan; a standalone intake
 * falls back to the queue snapshot saved at takeover time.
 */
export function collectReadyQueue(intakes, { startAuthorizationOf = null } = {}) {
  const records = (Array.isArray(intakes) ? intakes : [])
    .filter(record => record?.repoKey && Number.isSafeInteger(record.number))
  const recordByKey = new Map()
  for (const record of records) recordByKey.set(`${record.repoKey}#${record.number}`, record)

  function ownerOf(record, key) {
    if (record.parentKey) return recordByKey.get(record.parentKey) ?? null
    return record
  }
  function planItemFor(record, key, owner) {
    const items = owner?.plan?.items
    if (!Array.isArray(items)) return undefined
    let picked
    for (const item of items) {
      if (item?.key !== key) continue
      if (picked === undefined || item.included === true) picked = item
    }
    return picked
  }

  // Resolve each ticket against its persisted owning record only. Reading the same records in
  // another order (or a legacy losing plan that still lists the ticket) never changes the owner.
  const resolved = records.map(record => {
    const key = `${record.repoKey}#${record.number}`
    const owner = ownerOf(record, key)
    const item = planItemFor(record, key, owner)
    const ownerPlanHasItems = Boolean(record.parentKey && Array.isArray(owner?.plan?.items))
    return { record, key, item, authoritativeMissing: ownerPlanHasItems && item === undefined }
  })
  const planItems = new Map(resolved.filter(entry => entry.item).map(entry => [entry.key, entry.item]))
  // Legacy records without parentKey may still carry the root's plan items for their own
  // tickets. Add only keys that have no owner-resolved item so a losing plan can never
  // override the persisted owner's inclusion or conflict state or a #222 continuation summary.
  for (const record of records) {
    for (const item of record?.plan?.items ?? []) {
      if (item?.key && !planItems.has(item.key)) planItems.set(item.key, item)
    }
  }
  const unlockCounts = countEffectiveUnlockables([...planItems.values()].filter(item => item.included === true))
  const entries = []
  const entryKeys = new Set()
  for (const { record, key, item, authoritativeMissing } of resolved) {
    if (record.scope?.state === 'cancelled') continue
    const saved = record.queue ?? {}
    let handoffAuthorized = false
    if (typeof startAuthorizationOf === 'function') {
      try { handoffAuthorized = startAuthorizationOf(record) === true } catch { handoffAuthorized = false }
    }
    // A saved plan is authoritative even after its item leaves the included set:
    // cancellation must not fall back to the record's earlier ready snapshot.
    const ready = item
      ? item.included === true && item.summary !== true && item.role !== 'summary'
        && item.executableScope === 'ready' && !item.replanBlocked
      : !authoritativeMissing && saved.ready === true && record.role !== 'summary'
    if (!ready) continue
    entries.push({
      key,
      spaceId: record.spaceId ?? null,
      spaceName: record.spaceName ?? null,
      repoKey: record.repoKey,
      number: record.number,
      // Trusted plan identity: the owning record decides which iteration may dispatch it.
      iterationKey: item?.iterationKey ?? record.parentKey ?? null,
      requirementRevision: Number.isSafeInteger(item?.requirementRevision) ? item.requirementRevision : null,
      title: item?.title ?? record.title ?? null,
      manualPriority: finiteNumber(saved.manualPriority, finiteNumber(item?.queue?.manualPriority, 0)),
      unlockCount: unlockCounts.get(key) ?? 0,
      // Resume is a trusted upstream marker only. Start intent is kept separate.
      resume: saved.resume === true || item?.queue?.resume === true,
      // A scoped handoff can carry its own explicit start consent without rewriting
      // the record's shared authorization. Other records keep the persisted flag.
      startRequested: record.startIntent?.requested === true || handoffAuthorized,
      holdReason: holdTextOf(saved.hold ?? item?.queue?.hold) ?? (item?.replanBlocked?.length ? item.replanBlocked.map(entry => entry.reason).join('；') : null),
      readyAt: item?.queue?.readyAt ?? saved.readyAt ?? record.createdAt ?? null,
      ready: true,
    })
  }
  return orderReadyQueue(entries)
}

// Hold codes are consumed only when an upstream state source provides them; this
// candidate never writes them. Unknown codes are shown verbatim instead of guessed.
export const HOLD_REASONS = {
  stopped: '人工停止',
  'scope-revoked': '范围已撤销',
  'external-blocked': '外部核实阻塞',
}

export function holdTextOf(code) {
  if (!code) return null
  return HOLD_REASONS[code] ?? String(code)
}

/** Why an otherwise ordered entry must not enter the dispatchable list, or null. */
export function dispatchHoldReason(entry) {
  if (entry?.ready !== true) return '未就绪'
  if (entry?.startRequested !== true) return '未记录开工意图（等待用户明确开工）'
  return entry?.holdReason ?? null
}

/** Lifecycle hold text for a non-active space, or null when the space may dispatch. */
export function spaceLifecycleHold(state) {
  if (state === 'paused') return '空间已暂停，停止自动推进'
  if (state === 'archived') return '空间已归档，不再调度'
  if (state === 'unbound') return '空间已解除绑定，不再调度（仅保留历史记录）'
  return null
}

/**
 * Split an ordered ready queue into dispatchable entries and entries shown separately.
 * Only dispatchable entries may be handed to capacity/dispatch (T20b).
 * An optional spaceLifecycle lookup (spaceId -> state) holds entries whose space is
 * paused or archived: paused spaces stop advancing, archived spaces are never
 * scheduled; other spaces are unaffected.
 */
export function partitionReadyQueue(entries, { spaceLifecycle } = {}) {
  const dispatchable = []
  const waitingAuthorization = []
  const held = []
  for (const entry of orderReadyQueue(entries)) {
    const lifecycle = typeof spaceLifecycle === 'function' ? (spaceLifecycle(entry?.spaceId) ?? 'active') : 'active'
    const reason = dispatchHoldReason(entry) ?? spaceLifecycleHold(lifecycle)
    const next = { ...entry, dispatchable: reason === null }
    if (reason !== null) next.dispatchReason = reason
    if (reason === null) dispatchable.push(next)
    else if (entry.holdReason || lifecycle !== 'active') held.push(next)
    else waitingAuthorization.push(next)
  }
  return { dispatchable, waitingAuthorization, held }
}
