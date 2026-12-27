/**
 * #216 delivery archive readiness. Pure read-only projections over the local
 * work-record ledger. Nothing here writes GitHub, merges, closes, releases or
 * authorizes an action; callers use the result as a gate or a supervisor view.
 */

export const REQUIRED_PRE_MERGE_NODES = ['execution', 'review']
const NODE_LABELS = { execution: '执行', review: '审查', delivery: '交付' }
const ROLE_NODES = { execution: ['execution'], executor: ['execution'], reviewer: ['review'], review: ['review'], manager: [], owner: [], arbiter: [] }
const STATUS_LABELS = { missing: '缺失', deferred: '已暂存待写', unverified: '回执未核实（不重复写入）', writing: '写入中待核实', 'needs-decision': '未写入，需人工处理', prohibited: '明确禁止，未写入' }

function recordsOf(workStore, reference, spaceId = null) {
  if (!workStore || typeof workStore.list !== 'function') return []
  const found = workStore.list({ issueKey: reference })
  const rows = Array.isArray(found) ? found : []
  // #216: identical issue identities may exist in two spaces. A verified record
  // from another space must never satisfy this space's archive requirement.
  return spaceId ? rows.filter(record => record?.spaceId === spaceId) : rows
}

function nodeOf(record) { return record?.node ?? null }

function normalizeReference(entry) {
  if (typeof entry === 'string') return { reference: entry, role: null, node: null }
  return { reference: entry?.reference, role: entry?.role ?? null, node: entry?.node ?? null }
}

/**
 * A verified record is required for each business reference's execution and
 * review nodes. Pending/deferred/unverified records never count as archived.
 */
export function evaluatePreMergeReadiness({ workStore, references = [], spaceId = null }) {
  const targets = []
  const seen = new Set()
  const pending = []
  for (const raw of references) {
    const { reference, role, node } = normalizeReference(raw)
    if (typeof reference !== 'string' || reference.trim() === '') continue
    const required = node ? [node] : (role && ROLE_NODES[role] ? ROLE_NODES[role] : REQUIRED_PRE_MERGE_NODES)
    const key = reference + '|' + required.join(',')
    if (seen.has(key)) continue
    seen.add(key)
    const records = recordsOf(workStore, reference, spaceId)
    const nodes = {}
    for (const wanted of required) {
      const candidates = records.filter(record => nodeOf(record) === wanted)
      // Current truth is the newest relevant record. An old verified copy must
      // not hide a newer necessary pending/deferred/unverified write.
      const latest = candidates.at(-1) ?? null
      if (latest?.status === 'verified') {
        nodes[wanted] = { state: 'verified', recordKey: latest.workKey ?? null }
        continue
      }
      const state = latest ? String(latest.status ?? 'unverified') : 'missing'
      const gap = latest?.gap?.message ?? (state === 'missing' ? '缺少已写入并读回核实的' + NODE_LABELS[wanted] + '工作记录。' : '工作记录' + (NODE_LABELS[wanted] ?? wanted) + '尚未核实：' + (STATUS_LABELS[state] ?? state))
      nodes[wanted] = { state, recordKey: latest?.workKey ?? null, gap }
      pending.push({ kind: 'work-record', reference, node: wanted, status: state, recordKey: latest?.workKey ?? null, gap })
    }
    targets.push({ reference, nodes, ready: Object.values(nodes).every(entry => entry.state === 'verified') })
  }
  return { ready: pending.length === 0, status: pending.length === 0 ? 'ready' : 'pending', targets, pending, required: '合入前执行与审查工作记录已写入并读回核实' }
}

/**
 * Each expected successful action must have its own verified receipt for the
 * same action and receiptId (which pins the real delivery record and commit).
 */
export function evaluateReceiptReadiness({ workStore, receipts = [], spaceId = null }) {
  const checked = []
  const pending = []
  for (const raw of receipts) {
    const reference = raw?.reference
    const action = raw?.action
    const receiptId = raw?.receiptId
    if (typeof reference !== 'string' || typeof action !== 'string' || typeof receiptId !== 'string') {
      checked.push({ ...raw, state: 'missing', gap: '宿主成功结果缺少可核验的引用/动作/记录标识。' })
      pending.push({ kind: 'action-receipt', reference, repoKey: raw?.repoKey ?? null, action, receiptId: receiptId ?? null, status: 'missing', gap: '宿主成功结果缺少可核验的引用/动作/记录标识。' })
      continue
    }
    const records = recordsOf(workStore, reference, spaceId)
    const candidates = records.filter(record => record.action === action && record.receiptId === receiptId)
    const latest = candidates.at(-1) ?? null
    if (latest?.status === 'verified' && latest.source?.hostAction?.success === true) {
      checked.push({ reference, repoKey: raw.repoKey ?? null, action, receiptId, state: 'verified', recordKey: latest.workKey ?? null, url: latest.url ?? null })
      continue
    }
    const state = latest ? String(latest.status ?? 'unverified') : 'missing'
    const gap = latest?.gap?.message ?? (state === 'missing' ? '真实成功结果尚未写入动作回执。' : '动作回执尚未核实：' + (STATUS_LABELS[state] ?? state))
    checked.push({ reference, repoKey: raw.repoKey ?? null, action, receiptId, state, recordKey: latest?.workKey ?? null, gap, failed: true })
    pending.push({ kind: 'action-receipt', reference, repoKey: raw.repoKey ?? null, action, receiptId, status: state, recordKey: latest?.workKey ?? null, gap })
  }
  return { ready: pending.length === 0, status: receipts.length === 0 ? 'awaiting-merge' : pending.length === 0 ? 'ready' : 'pending', expected: checked.length, verified: checked.filter(item => item.state === 'verified').length, receipts: checked, pending }
}

/**
 * Combine the read-only projections with real host results. `closed` is
 * informational only and never takes part in ready/archive.ready.
 */
/** Include host-successful action receipts still pending in the ledger (merge, release, deploy). */
export function outstandingReceiptTargets({ workStore, references = [], spaceId = null }) {
  const seen = new Set()
  const targets = []
  for (const reference of references) {
    for (const record of recordsOf(workStore, reference, spaceId)) {
      if (!['merge', 'release', 'deploy'].includes(record.action)) continue
      if (record.status === 'verified') continue
      if (record.source?.hostAction?.success !== true) continue
      if (typeof record.receiptId !== 'string' || record.receiptId === '') continue
      const key = reference + '|' + record.action + '|' + record.receiptId
      if (seen.has(key)) continue
      seen.add(key)
      targets.push({ reference, action: record.action, receiptId: record.receiptId, repoKey: record.source?.repoKey ?? null })
    }
  }
  return targets
}
export function buildDeliveryReadiness({ scope = 'single', reference, preMerge, receipts: receiptCheck, deliveries = [], closed = false, remaining = [] }) {
  const pre = preMerge ?? { ready: false, status: 'pending', targets: [], pending: [] }
  const deliveryRows = deliveries.map(item => ({ ...item }))
  const completed = deliveryRows.filter(item => item.status === 'merged' || item.status === 'delivered')
  const awaiting = deliveryRows.filter(item => item.status !== 'merged' && item.status !== 'delivered')
  const archive = receiptCheck ?? { ready: false, status: 'awaiting-merge', expected: 0, verified: 0, receipts: [], pending: [] }
  const delivery = { status: deliveryRows.length > 0 && awaiting.length === 0 ? 'delivered' : completed.length > 0 ? 'partial' : 'pending', total: deliveryRows.length, completed: completed.length, awaiting: awaiting.map(item => ({ reference: item.reference, repoKey: item.repoKey ?? null })) }
  const pending = [
    ...pre.pending.map(item => ({ ...item })),
    ...awaiting.map(item => ({ kind: 'delivery', reference: item.reference, repoKey: item.repoKey ?? null, status: 'awaiting-merge', gap: '该交付目标尚未产生已核实的成功事实。' })),
    ...(archive.pending ?? []).map(item => ({ ...item })),
    ...remaining.map(item => ({ ...item })),
  ]
  const ready = pre.ready === true && delivery.status === 'delivered' && archive.ready === true
  const reason = ready ? 'ready' : pre.ready !== true ? 'PRE_MERGE_RECORDS_MISSING' : delivery.status !== 'delivered' ? 'DELIVERY_PENDING' : 'DELIVERY_RECEIPT_MISSING'
  return { scope, reference, ready, status: ready ? 'ready' : 'pending', reason, closed: closed === true, preMerge: pre, delivery, archive, completed, pending }
}

export function renderDeliveryReadiness(value) {
  if (!value || typeof value !== 'object') return '交付存档核对：无结果。'
  const scopeLabel = value.scope === 'iteration' ? '迭代逐仓' : '独立单'
  const lines = [`交付存档核对 · ${scopeLabel} · ${value.reference ?? '未知引用'}`]
  lines.push('存档就绪：' + (value.ready ? '已就绪（合入前必要记录与已成功交付的动作回执均已核实）' : '未就绪 · ' + (value.reason ?? '待补')) + '；核档不依赖工单关闭（工单关闭=' + String(value.closed === true) + '）。')
  lines.push('合入前必要记录：' + (value.preMerge?.ready ? '已就绪' : '待补') + '（执行与审查）；真实交付结果：已确认 ' + String(value.delivery?.completed ?? 0) + ' / ' + String(value.delivery?.total ?? 0) + '。')
  lines.push('动作回执存档：' + (value.archive?.ready ? '已就绪' : value.archive?.status === 'awaiting-merge' ? '等待真实合入结果' : '缺失或未核实') + '（已核实 ' + String(value.archive?.verified ?? 0) + ' / ' + String(value.archive?.expected ?? 0) + '）。')
  if (value.completed?.length) {
    lines.push('', '真实成功事实（已由宿主核实，不因回执失败回滚，也不会为补回执重放）：')
    for (const item of value.completed) {
      const where = item.repoKey ? ' · ' + item.repoKey : ''
      const ref = item.prNumber ? ' · PR #' + item.prNumber : ''
      const commit = item.commit ? ' · ' + String(item.commit).slice(0, 12) : ''
      lines.push(`· ${item.reference ?? value.reference}${where} · ${item.action ?? 'merge'} · 状态 ${item.status}${ref}${commit}${item.url ? ' · ' + item.url : ''}`)
    }
  }
  if (value.pending?.length) {
    lines.push('', '待补事项：')
    for (const item of value.pending) {
      const kind = item.kind === 'work-record' ? '工作记录' : item.kind === 'action-receipt' ? '动作回执' : '交付进展'
      const node = item.node ? ' · ' + (NODE_LABELS[item.node] ?? item.node) : ''
      const repo = item.repoKey ? ' · ' + item.repoKey : ''
      const action = item.action ? ' · ' + item.action : ''
      lines.push(`· [${kind}] ${item.reference ?? value.reference}${repo}${node}${action} · ${STATUS_LABELS[item.status] ?? item.status}：${item.gap ?? '待补'}`)
    }
  } else if (value.ready) lines.push('', '无待补事项。')
  return lines.join('\n')
}
