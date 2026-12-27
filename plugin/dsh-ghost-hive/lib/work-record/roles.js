// #210: role duties and node placement for work records. Role identity is always
// bound to host state (manager/owner session, current execution, submitted review
// round or concluded adjudication); model-supplied role text can never elevate it.

export const NODE_LABELS = { allocation: '分配', execution: '执行', review: '审查', delivery: '交付', oversight: '监督诊断' }
export const ACTION_LABELS = { merge: '合入', release: '发布', deploy: '部署' }

export const ROLE_DUTIES = {
  manager: {
    nodes: ['allocation', 'delivery'],
    kinds: ['milestone', 'note', 'decision', 'verification', 'handoff', 'update', 'receipt'],
    defaultNode: kind => (kind === 'handoff' || kind === 'decision' ? 'allocation' : 'delivery'),
  },
  owner: {
    nodes: ['allocation', 'delivery'],
    kinds: ['milestone', 'note', 'decision', 'verification', 'handoff', 'update', 'receipt'],
    defaultNode: kind => (kind === 'handoff' || kind === 'decision' ? 'allocation' : 'delivery'),
  },
  execution: {
    nodes: ['execution'],
    kinds: ['milestone', 'note', 'decision', 'finding', 'verification', 'update', 'handoff'],
    defaultNode: () => 'execution',
  },
  reviewer: {
    nodes: ['review'],
    kinds: ['review', 'decision', 'finding', 'verification', 'note'],
    defaultNode: () => 'review',
  },
  arbiter: {
    nodes: ['review'],
    kinds: ['arbitration', 'decision', 'review', 'verification', 'note'],
    defaultNode: () => 'review',
  },
  supervisor: {
    nodes: ['oversight'],
    kinds: ['anomaly'],
    defaultNode: () => 'oversight',
  },
  diagnostician: {
    nodes: ['oversight'],
    kinds: ['anomaly'],
    defaultNode: () => 'oversight',
  },
}

export const ROLE_ORDER = ['manager', 'execution', 'owner', 'reviewer', 'arbiter']

export function dutyFor(role) {
  return ROLE_DUTIES[role] ?? null
}

export function defaultNodeFor(role, kind) {
  const duty = dutyFor(role)
  return duty ? duty.defaultNode(kind) : 'execution'
}

export function allowedNode(role, kind, node, { hostReceipt = false } = {}) {
  if (hostReceipt) return role === 'manager' || role === 'owner' ? 'delivery' : null
  const duty = dutyFor(role)
  if (!duty) return null
  const requested = node === undefined || node === null || node === '' ? null : String(node).trim().toLowerCase()
  const chosen = requested ?? duty.defaultNode(kind)
  return duty.nodes.includes(chosen) ? chosen : null
}

/** A human-readable, public-safe origin label; session ids stay in local record source. */
export function originLabel(role, node, source = {}) {
  const parts = [roleLabel(role), NODE_LABELS[node] ?? node ?? '']
  const binding = source?.binding ?? {}
  if (binding.type === 'review' && binding.reviewId) parts.push('审查 ' + binding.reviewId + (binding.round ? ' 第 ' + binding.round + ' 轮' : ''))
  else if (binding.type === 'arbitration' && binding.adjudicationId) parts.push('仲裁 ' + binding.adjudicationId)
  else if (binding.type === 'execution' && binding.executionId) parts.push('执行 ' + binding.executionId)
  else if (binding.type === 'owner' && binding.repoKey) parts.push('仓库负责人 ' + binding.repoKey)
  else if (binding.type === 'manager' && binding.spaceId) parts.push('空间主管 ' + binding.spaceId)
  else if (binding.type === 'anomaly') parts.push((binding.source === 'diagnostics' ? '诊断' : '监督') + '异常 ' + (binding.attestationId ?? '已核实'))
  else if (binding.type === 'action' && binding.action) parts.push((ACTION_LABELS[binding.action] ?? binding.action) + '回执 ' + (binding.receiptId ?? ''))
  return parts.filter(Boolean).join(' · ')
}

function roleLabel(role) {
  return ({ manager: '主管', owner: '仓库负责人', execution: '执行者', reviewer: '审查者', arbiter: '仲裁者', supervisor: '监督者', diagnostician: '诊断者' })[role] ?? role
}

export function isReceiptKind(role, kind) { return kind === 'receipt' && (role === 'manager' || role === 'owner') }

export function normalizeReceiptAction(action) {
  const value = String(action ?? '').trim().toLowerCase()
  return ['merge', 'release', 'deploy'].includes(value) ? value : null
}
