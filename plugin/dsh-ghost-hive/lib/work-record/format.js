import crypto from 'node:crypto'
import { sanitizeRecordText, sanitizeEvidenceUrl } from './sanitize.js'
import { dutyFor, allowedNode, originLabel, ACTION_LABELS, NODE_LABELS, normalizeReceiptAction } from './roles.js'
import { assessVerificationReuse, reuseMarkdownLines } from '../verification-reuse.js'

const ROLE_ALIASES = new Map([
  ['execution', 'execution'], ['executor', 'execution'], ['执行', 'execution'], ['执行者', 'execution'],
  ['manager', 'manager'], ['space-manager', 'manager'], ['总管', 'manager'], ['主管', 'manager'],
  ['owner', 'owner'], ['repo-owner', 'owner'], ['负责人', 'owner'], ['仓库负责人', 'owner'],
  ['reviewer', 'reviewer'], ['review', 'reviewer'], ['审查者', 'reviewer'], ['审查', 'reviewer'],
  ['arbiter', 'arbiter'], ['arbitration', 'arbiter'], ['仲裁者', 'arbiter'], ['仲裁', 'arbiter'],
  ['supervisor', 'supervisor'], ['监督者', 'supervisor'], ['diagnostician', 'diagnostician'], ['诊断者', 'diagnostician'],
])
const ROLE_LABELS = { execution: '执行者', manager: '主管', owner: '仓库负责人', reviewer: '审查者', arbiter: '仲裁者', supervisor: '监督者', diagnostician: '诊断者' }
const KIND_LABELS = { milestone: '阶段成果', note: '工作记录', decision: '决定与取舍', finding: '调查发现', verification: '验证结果', review: '审查结论', arbitration: '仲裁结论', handoff: '交接记录', update: '进展更新', anomaly: '已核实异常', receipt: '动作回执' }
const KINDS = new Set(Object.keys(KIND_LABELS))
const LIMITS = { title: 160, summary: 8000, items: 20, tradeoff: 1200, next: 1200, blocker: 1200, branch: 255, label: 300, command: 1000, result: 4000, evidenceLabel: 200, evidenceUrl: 2000 }

export class WorkRecordError extends Error {
  constructor(code, message) { super(message); this.name = 'WorkRecordError'; this.code = code }
}

function requiredObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new WorkRecordError('INVALID_WORK_RECORD', '工作记录必须是对象。')
  return value
}

function stringList(value, field, maxItem) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new WorkRecordError('INVALID_WORK_RECORD', field + ' 必须是数组。')
  if (value.length > LIMITS.items) throw new WorkRecordError('INVALID_WORK_RECORD', field + ' 过多（上限 ' + LIMITS.items + ' 条）。')
  return value.map((item, index) => {
    if (typeof item !== 'string') throw new WorkRecordError('INVALID_WORK_RECORD', field + ' 第 ' + (index + 1) + ' 条必须是文本。')
    const { text } = sanitizeRecordText(item)
    if (!text) throw new WorkRecordError('INVALID_WORK_RECORD', field + ' 第 ' + (index + 1) + ' 条不能为空。')
    if (text.length > maxItem) throw new WorkRecordError('INVALID_WORK_RECORD', field + ' 第 ' + (index + 1) + ' 条过长（上限 ' + maxItem + ' 字符）。')
    return text
  })
}

function textField(value, field, max, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new WorkRecordError('INCOMPLETE_WORK_RECORD', field + ' 不能为空。')
    return ''
  }
  if (typeof value !== 'string') throw new WorkRecordError('INVALID_WORK_RECORD', field + ' 必须是文本。')
  const { text } = sanitizeRecordText(value)
  if (required && !text) throw new WorkRecordError('INCOMPLETE_WORK_RECORD', field + ' 不能为空。')
  if (text.length > max) throw new WorkRecordError('INVALID_WORK_RECORD', field + ' 过长（上限 ' + max + ' 字符）。')
  return text
}

function normalizeVersion(value, required) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new WorkRecordError('INCOMPLETE_WORK_RECORD', '执行者阶段成果必须写明版本（分支、提交或版本说明）。')
    return null
  }
  let raw
  if (typeof value === 'string') raw = { label: value }
  else raw = requiredObject(value)
  const branch = textField(raw.branch, '版本分支', LIMITS.branch)
  // A commit SHA is public version evidence, not an opaque secret: validate it directly
  // instead of running the generic long-hex credential redactor over it.
  let commit = ''
  const rawCommit = raw.commit ?? raw.head
  if (rawCommit !== undefined && rawCommit !== null && rawCommit !== '') {
    if (typeof rawCommit !== 'string') throw new WorkRecordError('INVALID_WORK_RECORD', '版本提交必须是文本。')
    commit = rawCommit.trim().toLowerCase()
    if (!/^(?:[0-9a-f]{7,64})$/.test(commit)) throw new WorkRecordError('INVALID_WORK_RECORD', '版本提交必须是 7–64 位十六进制 Git 提交哈希。')
  }
  const label = textField(raw.label ?? raw.tag, '版本说明', LIMITS.label)
  let digest = ''
  if (raw.digest !== undefined && raw.digest !== null && raw.digest !== '') {
    if (typeof raw.digest !== 'string') throw new WorkRecordError('INVALID_WORK_RECORD', '版本摘要必须是文本。')
    const match = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(raw.digest.trim())
    if (!match) throw new WorkRecordError('INVALID_WORK_RECORD', '版本摘要 digest 必须是 sha256 十六进制值。')
    digest = 'sha256:' + match[1].toLowerCase()
  }
  if (branch && /[\s~^:?*\[\\]/.test(branch)) throw new WorkRecordError('INVALID_WORK_RECORD', '版本分支格式无效。')
  if (!branch && !commit && !label && !digest) {
    if (required) throw new WorkRecordError('INCOMPLETE_WORK_RECORD', '执行者阶段成果必须写明版本（分支、提交或版本说明）。')
    return null
  }
  return { branch: branch || null, commit: commit || null, label: label || null, ...(digest ? { digest } : {}) }
}

function normalizeVerification(value, required) {
  if (value === undefined || value === null) {
    if (required) throw new WorkRecordError('INCOMPLETE_WORK_RECORD', '执行者阶段成果必须写明验证结果。')
    return []
  }
  if (!Array.isArray(value)) throw new WorkRecordError('INVALID_WORK_RECORD', '验证结果必须是数组。')
  if (value.length > LIMITS.items) throw new WorkRecordError('INVALID_WORK_RECORD', '验证结果过多（上限 ' + LIMITS.items + ' 条）。')
  if (required && value.length === 0) throw new WorkRecordError('INCOMPLETE_WORK_RECORD', '执行者阶段成果必须写明验证结果。')
  return value.map((item, index) => {
    if (typeof item === 'string') item = { result: item }
    const raw = requiredObject(item)
    const command = textField(raw.command, '验证命令 ' + (index + 1), LIMITS.command)
    const result = textField(raw.result, '验证结果 ' + (index + 1), LIMITS.result, { required: true })
    let exitCode = null
    if (raw.exitCode !== undefined && raw.exitCode !== null) {
      if (!Number.isInteger(raw.exitCode) || raw.exitCode < 0 || raw.exitCode > 255) throw new WorkRecordError('INVALID_WORK_RECORD', '验证退出码必须是 0–255 的整数。')
      exitCode = raw.exitCode
    }
    let passed = null
    if (raw.passed !== undefined && raw.passed !== null) {
      if (typeof raw.passed !== 'boolean') throw new WorkRecordError('INVALID_WORK_RECORD', '验证 passed 必须是布尔值。')
      passed = raw.passed
    }
    if (passed !== null && exitCode !== null && passed !== (exitCode === 0)) throw new WorkRecordError('INVALID_WORK_RECORD', '验证结果 passed 与退出码矛盾。')
    if (passed === null && exitCode !== null) passed = exitCode === 0
    return { command: command || null, result, exitCode, passed }
  })
}

function normalizeEvidence(value, required) {
  if (value === undefined || value === null) {
    if (required) throw new WorkRecordError('INCOMPLETE_WORK_RECORD', '角色留档必须提供至少一条可作为依据的公开证据链接。')
    return []
  }
  if (!Array.isArray(value)) throw new WorkRecordError('INVALID_WORK_RECORD', '证据必须是数组。')
  if (value.length > LIMITS.items) throw new WorkRecordError('INVALID_WORK_RECORD', '证据过多（上限 ' + LIMITS.items + ' 条）。')
  if (required && value.length === 0) throw new WorkRecordError('INCOMPLETE_WORK_RECORD', '角色留档必须提供至少一条可作为依据的公开证据链接。')
  return value.map((item, index) => {
    const raw = typeof item === 'string' ? { url: item } : requiredObject(item)
    if (typeof raw.url !== 'string' || raw.url.length > LIMITS.evidenceUrl) throw new WorkRecordError('INVALID_WORK_RECORD', '证据 ' + (index + 1) + ' 缺少有效的 http(s) 链接。')
    const url = sanitizeEvidenceUrl(raw.url)
    if (!url) throw new WorkRecordError('INVALID_WORK_RECORD', '证据 ' + (index + 1) + ' 只接受公开的 http(s) 链接，拒绝本机路径和凭据。')
    const label = textField(raw.label, '证据说明 ' + (index + 1), LIMITS.evidenceLabel) || new URL(url).hostname
    return { label, url: url.length > LIMITS.evidenceUrl ? url.slice(0, LIMITS.evidenceUrl) : url }
  })
}

/** Validate, redact and normalize a submission. Nothing here touches disk or GitHub. */
export function normalizeRoleToken(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  return ROLE_ALIASES.get(String(raw).trim().toLowerCase()) ?? null
}

export function prepareWorkRecord(ref, input, context = {}) {
  const raw = requiredObject(input)
  const requestedRole = raw.role === undefined ? null : ROLE_ALIASES.get(String(raw.role).trim().toLowerCase())
  if (raw.role !== undefined && !requestedRole) throw new WorkRecordError('INVALID_WORK_RECORD', '未知的工作记录角色：' + String(raw.role).slice(0, 40))
  const role = context.role ?? requestedRole ?? 'execution'
  if (!role) throw new WorkRecordError('INVALID_WORK_RECORD', '未知的工作记录角色：' + String(raw.role).slice(0, 40))
  const kind = raw.kind === undefined ? 'milestone' : String(raw.kind).trim().toLowerCase()
  if (!KINDS.has(kind)) throw new WorkRecordError('INVALID_WORK_RECORD', '未知的工作记录类型：' + kind.slice(0, 40))
  const hostReceipt = context.hostActionReceipt ?? null
  const duty = dutyFor(role)
  if (!duty) throw new WorkRecordError('INVALID_WORK_RECORD', '未知的工作记录角色：' + role)
  if (kind === 'receipt' && !hostReceipt) throw new WorkRecordError('WORK_RECORD_HOST_ATTESTATION_REQUIRED', '动作回执只能由宿主在动作成功后生成，模型提交不能自建合入、发布或部署回执。')
  if (!hostReceipt && !duty.kinds.includes(kind)) throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', `角色「${ROLE_LABELS[role] ?? role}」不能提交「${KIND_LABELS[kind] ?? kind}」类型的工作记录。`)
  const node = allowedNode(role, hostReceipt ? 'receipt' : kind, raw.node, { hostReceipt: Boolean(hostReceipt) })
  if (!node) throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', `角色「${ROLE_LABELS[role] ?? role}」的记录不能归到节点「${String(raw.node ?? '').slice(0, 40) || '默认'}」；可归入：${duty.nodes.join('、')}。`)
  const executor = role === 'execution'
  let action = null
  let receiptId = null
  if (hostReceipt) {
    action = normalizeReceiptAction(hostReceipt.action)
    if (!action) throw new WorkRecordError('INVALID_WORK_RECORD', '动作回执 action 只接受 merge、release 或 deploy。')
    if (typeof hostReceipt.receiptId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:#/-]{0,127}$/.test(hostReceipt.receiptId)) throw new WorkRecordError('INVALID_WORK_RECORD', '动作回执缺少有效的宿主回执标识。')
    receiptId = hostReceipt.receiptId
  }
  const title = textField(raw.title, '标题', LIMITS.title, { required: true })
  const summary = textField(raw.summary, '关键结论', LIMITS.summary, { required: true })
  const tradeoffs = stringList(raw.tradeoffs, '关键取舍', LIMITS.tradeoff)
  if (executor && tradeoffs.length === 0) throw new WorkRecordError('INCOMPLETE_WORK_RECORD', '执行者阶段成果必须写明至少一条关键取舍。')
  const version = normalizeVersion(raw.version, executor)
  const verification = normalizeVerification(raw.verification, executor)
  const evidence = normalizeEvidence(raw.evidence, true)
  const outerTarget = version && (version.commit || version.label || version.digest)
    ? {
        kind: raw.reuse?.target?.kind ?? 'candidate',
        ...(version.commit ? { commit: version.commit } : {}),
        ...(version.label ? { version: version.label } : {}),
        ...(version.digest ? { digest: version.digest } : {}),
      }
    : null
  const reuse = raw.reuse !== undefined && raw.reuse !== null
    ? assessVerificationReuse(raw.reuse, {
        target: outerTarget,
        spaceId: context.spaceId ?? null,
        lookupPriorReceipt: context.lookupPriorReceipt ?? null,
        executionStore: context.executionStore ?? null,
        createError: (code, message) => new WorkRecordError(code, message),
      })
    : null
  if (role === 'supervisor' || role === 'diagnostician') {
    if (verification.length === 0) throw new WorkRecordError('WORK_RECORD_ANOMALY_UNVERIFIED', '监督与诊断只记录经核实的重要异常，必须提供实际验证结果。')
    if (verification.some(item => item.passed === false) || !verification.some(item => item.passed === true)) throw new WorkRecordError('WORK_RECORD_ANOMALY_UNVERIFIED', '监督与诊断异常必须由通过的实际核实验证，不记录未核实或失败猜测。')
  }
  const nextSteps = stringList(raw.nextSteps, '下一步', LIMITS.next)
  const blockers = stringList(raw.blockers, '阻塞或待决', LIMITS.blocker)
  let recordId = null
  if (raw.recordId !== undefined && raw.recordId !== null) {
    if (typeof raw.recordId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw.recordId)) throw new WorkRecordError('INVALID_WORK_RECORD', 'recordId 只允许 1–64 位字母、数字及 . _ -。')
    recordId = raw.recordId
  }
  const source = context.source && typeof context.source === 'object' ? context.source : null
  const fields = { role, kind, node, title, summary, tradeoffs, version, verification, evidence, nextSteps, blockers, recordId, source, action, receiptId, reuse }
  const canonical = JSON.stringify({ issue: ref.key, role, kind, title, summary, tradeoffs, version, verification, evidence, nextSteps, blockers, recordId, ...(reuse ? { reuse } : {}), ...(action ? { action, receiptId } : {}) })
  const workKey = 'wr-' + crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16)
  const changedList = (input, output) => Array.isArray(input) && input.some((item, i) => typeof item === 'string' ? item !== output[i] : false)
  const verificationChanged = Array.isArray(raw.verification) && raw.verification.some((item, i) => {
    const original = typeof item === 'string' ? { command: '', result: item } : (item && typeof item === 'object' ? item : {})
    return (typeof original.command === 'string' && original.command !== (verification[i]?.command ?? ''))
      || (typeof original.result === 'string' && original.result !== verification[i]?.result)
  })
  const evidenceChanged = Array.isArray(raw.evidence) && raw.evidence.some((item, i) => {
    const original = typeof item === 'string' ? { url: item } : (item && typeof item === 'object' ? item : {})
    return (typeof original.url === 'string' && original.url !== evidence[i]?.url)
      || (typeof original.label === 'string' && original.label !== evidence[i]?.label)
  })
  const versionChanged = raw.version && typeof raw.version === 'object' && !Array.isArray(raw.version)
    ? (typeof raw.version.branch === 'string' && raw.version.branch !== version?.branch)
      || (typeof raw.version.label === 'string' && raw.version.label !== version?.label)
      || (typeof raw.version.tag === 'string' && raw.version.tag !== version?.label)
    : typeof raw.version === 'string' && raw.version !== version?.label
  const redacted = raw.title !== title || raw.summary !== summary
    || changedList(raw.tradeoffs, tradeoffs) || changedList(raw.nextSteps, nextSteps) || changedList(raw.blockers, blockers)
    || verificationChanged || evidenceChanged || versionChanged || Boolean(reuse?.redacted)
  const formatted = renderMarkdown(ref, { workKey, ...fields })
  if (formatted.markdown.length > 60000) throw new WorkRecordError('INVALID_WORK_RECORD', '工作记录正文过长（上限 60000 字符）；请精简取舍、验证结果或证据。')
  return { workKey, ...fields, ...formatted, redacted }
}

/** Structured markdown with an unforgeable-by-accident trailing marker; the marker is added only here. */
export function renderMarkdown(ref, fields) {
  const lines = []
  lines.push('### ' + fields.title)
  lines.push('')
  lines.push('**工作记录**：' + (ROLE_LABELS[fields.role] ?? fields.role) + ' · ' + (KIND_LABELS[fields.kind] ?? fields.kind) + ' · ' + fields.workKey)
  if (fields.source || fields.node) lines.push('**留档来源**：' + (fields.source ? originLabel(fields.role, fields.node, fields.source) : (NODE_LABELS[fields.node] ?? fields.node ?? '')))
  if (fields.action) lines.push('**动作回执**：' + (ACTION_LABELS[fields.action] ?? fields.action) + ' · ' + fields.receiptId)
  lines.push('')
  lines.push('**关键结论**')
  lines.push(fields.summary)
  if (fields.tradeoffs.length) {
    lines.push('', '**关键取舍**')
    for (const item of fields.tradeoffs) lines.push('- ' + item)
  }
  if (fields.version) {
    lines.push('', '**版本**')
    if (fields.version.branch) lines.push('- 分支：' + fields.version.branch)
    if (fields.version.commit) lines.push('- 提交：' + fields.version.commit)
    if (fields.version.digest) lines.push('- 摘要：' + fields.version.digest)
    if (fields.version.label) lines.push('- 版本说明：' + fields.version.label)
  }
  if (fields.verification.length) {
    lines.push('', '**验证结果**')
    for (const item of fields.verification) {
      const parts = []
      if (item.passed === true) parts.push('通过')
      else if (item.passed === false) parts.push('未通过')
      if (item.exitCode !== null) parts.push('退出码 ' + item.exitCode)
      const prefix = parts.length ? parts.join('，') + ' · ' : ''
      lines.push('- ' + prefix + (item.command ? '命令：' + item.command + ' · ' : '') + '结果：' + item.result)
    }
  }
  if (fields.reuse) {
    lines.push(...reuseMarkdownLines(fields.reuse))
  }
  if (fields.evidence.length) {
    lines.push('', '**必要证据**')
    for (const item of fields.evidence) lines.push('- ' + item.label + '：<' + item.url + '>')
  }
  if (fields.nextSteps.length) {
    lines.push('', '**下一步**')
    for (const item of fields.nextSteps) lines.push('- ' + item)
  }
  if (fields.blockers.length) {
    lines.push('', '**阻塞或待决**')
    for (const item of fields.blockers) lines.push('- ' + item)
  }
  const prefix = lines.join('\n').trimEnd()
  const contentDigest = crypto.createHash('sha256').update(prefix).digest('hex')
  const marker = '<!-- ghost-hive-work-record v1 issue=' + ref.key + ' key=' + fields.workKey + ' content=' + contentDigest + ' -->'
  const markdown = prefix + '\n' + marker + '\n'
  const digest = crypto.createHash('sha256').update(normalizeBody(markdown)).digest('hex')
  return { markdown, digest, contentDigest }
}

export function normalizeBody(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trimEnd()
}

const MARKER_RE = /^<!-- ghost-hive-work-record v1 issue=([^\s]+) key=(wr-[0-9a-f]{16}) content=([0-9a-f]{64}) -->$/

/** Only the last line can be a trusted record marker, and its content digest must match. */
export function parseWorkMarker(body, targetKey) {
  const normalized = normalizeBody(body)
  const cut = normalized.lastIndexOf('\n')
  if (cut < 0) return null
  const match = MARKER_RE.exec(normalized.slice(cut + 1))
  if (!match) return null
  const content = normalized.slice(0, cut)
  const digest = crypto.createHash('sha256').update(content).digest('hex')
  return { issueKey: match[1], workKey: match[2], contentDigest: match[3], valid: match[1] === targetKey && digest === match[3] }
}

export function summarizePrepared(prepared) {
  return {
    workKey: prepared.workKey, role: prepared.role, kind: prepared.kind, node: prepared.node, source: prepared.source, action: prepared.action, receiptId: prepared.receiptId, title: prepared.title,
    summary: prepared.summary, tradeoffs: prepared.tradeoffs, version: prepared.version,
    verification: prepared.verification, evidence: prepared.evidence,
    nextSteps: prepared.nextSteps, blockers: prepared.blockers,
    markdown: prepared.markdown, digest: prepared.digest, contentDigest: prepared.contentDigest,
    redacted: prepared.redacted,
  }
}

export { ROLE_LABELS, KIND_LABELS }
