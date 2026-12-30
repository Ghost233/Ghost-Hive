import { sanitizeRecordText } from './work-record/sanitize.js'

export const NON_FRESH_DISCLAIMER = '复用旧版本有效观察，不冒充目标版本新实测。'
export const REUSE_PASS_VERDICT_RE = /^(?:pass(?:ed|ing)?|verified|approved|ok|green|success|通过|已通过|已验证)(?:$|\s|[-_:/])/i

const UNKNOWN_VERSION_SENTINELS = new Set([
  '', 'unknown', 'unverified', 'n/a', 'na', 'none', 'tbd', '?', '不明', '未知', '待核实', '未核实',
])
const COMMIT_RE = /^[0-9a-f]{7,64}$/i
const DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/i
const TARGET_KINDS = new Set(['package', 'website', 'candidate', 'commit', 'investigation', 'unknown'])
const IMPACT_STATUSES = new Set(['confirmed', 'unknown', 'uncertain'])
const VALUE_LEVELS = new Set(['high', 'medium', 'low', 'none'])
const COST_LEVELS = new Set(['low', 'medium', 'high'])
const CONTENTION_LEVELS = new Set(['none', 'low', 'high'])
const MAX_ITEMS = 20

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function defaultCreateError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function makeError(code, message, createError = defaultCreateError) {
  return createError(code, message)
}

function isUnknownVersionText(value) {
  if (!nonEmpty(value)) return true
  const cleaned = value.trim().toLowerCase()
  return UNKNOWN_VERSION_SENTINELS.has(cleaned) || /版本不明|版本未知|unknown\s+version|unverified\s+version/i.test(cleaned)
}

function sanitizeText(value, maxLen = 300, tracker = null) {
  if (value === undefined || value === null) return null
  const raw = String(value)
  const { text } = sanitizeRecordText(raw)
  const trimmed = raw.trim()
  if (tracker && text !== trimmed) tracker.redacted = true
  return text ? text.slice(0, maxLen) : null
}

function normalizeStringList(raw, field, createError, tracker, { maxItems = MAX_ITEMS, maxItemLen = 200 } = {}) {
  if (raw === undefined || raw === null) return null
  const arr = typeof raw === 'string' ? [raw] : raw
  if (!Array.isArray(arr)) throw makeError('INVALID_REUSE_ASSESSMENT', field + ' 必须是字符串或数组。', createError)
  if (arr.length > maxItems) throw makeError('INVALID_REUSE_ASSESSMENT', field + ' 条数超过上限（' + maxItems + '）。', createError)
  const out = []
  for (const item of arr) {
    if (typeof item !== 'string') throw makeError('INVALID_REUSE_ASSESSMENT', field + ' 条目必须是文本。', createError)
    const cleaned = sanitizeText(item, maxItemLen, tracker)
    if (cleaned) out.push(cleaned)
  }
  return [...new Set(out)]
}

function normalizeEnv(raw, createError, tracker) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw === 'string') {
    return sanitizeText(raw, 500, tracker)
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {}
    for (const key of Object.keys(raw).sort()) {
      const value = raw[key]
      if (!nonEmpty(key) || value === undefined || value === null || value === '') continue
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        const cleaned = sanitizeText(String(value), 300, tracker)
        if (cleaned) out[key.trim().slice(0, 64)] = cleaned
      }
    }
    return Object.keys(out).length > 0 ? out : null
  }
  throw makeError('INVALID_REUSE_ASSESSMENT', '环境信息必须是文本或键值对象。', createError)
}

function normalizeDeps(raw, createError, tracker) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('INVALID_REUSE_ASSESSMENT', '依赖信息必须是键值对象。', createError)
  }
  const out = {}
  for (const key of Object.keys(raw).sort()) {
    const value = raw[key]
    if (!nonEmpty(key) || value === undefined || value === null) continue
    const cleanKey = sanitizeText(key, 100, tracker)
    const cleanVal = sanitizeText(String(value), 160, tracker)
    if (cleanKey && cleanVal !== null) out[cleanKey] = cleanVal
  }
  return Object.keys(out).length > 0 ? out : {}
}

function normalizeTargetSummary(raw, createError, tracker) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('INVALID_REUSE_ASSESSMENT', '版本对象必须是对象。', createError)
  }
  const rawKind = nonEmpty(raw.kind) ? raw.kind.trim().toLowerCase() : 'unknown'
  if (!TARGET_KINDS.has(rawKind)) {
    throw makeError('INVALID_REUSE_ASSESSMENT', '不支持的受验对象类型：' + rawKind, createError)
  }
  const version = raw.version !== undefined && raw.version !== null && String(raw.version).trim() !== ''
    ? sanitizeText(raw.version, 200, tracker)
    : null
  let commit = null
  if (raw.commit !== undefined && raw.commit !== null && String(raw.commit).trim() !== '') {
    const candidate = String(raw.commit).trim().toLowerCase()
    if (!COMMIT_RE.test(candidate)) throw makeError('INVALID_REUSE_ASSESSMENT', 'commit 必须是 7–64 位十六进制 Git 哈希。', createError)
    commit = candidate
  }
  let digest = null
  if (raw.digest !== undefined && raw.digest !== null && String(raw.digest).trim() !== '') {
    const match = DIGEST_RE.exec(String(raw.digest).trim())
    if (!match) throw makeError('INVALID_REUSE_ASSESSMENT', 'digest 必须是 sha256 十六进制值。', createError)
    digest = 'sha256:' + match[1].toLowerCase()
  }
  const label = raw.label !== undefined && raw.label !== null && String(raw.label).trim() !== ''
    ? sanitizeText(raw.label, 200, tracker)
    : null
  const concreteVersion = version !== null && !isUnknownVersionText(version)
  const inferredKnown = rawKind !== 'unknown' && (concreteVersion || commit !== null || digest !== null)
  const status = typeof raw.versionStatus === 'string' ? raw.versionStatus.trim().toLowerCase() : ''
  const versionKnown = raw.versionKnown === false || status === 'unknown' ? false : inferredKnown
  return { kind: rawKind, version, commit, digest, label, versionKnown }
}

function versionsEqual(a, b) {
  if (!a || !b) return false
  if (a.version && b.version && a.version !== b.version) return false
  if (a.commit && b.commit && a.commit !== b.commit) return false
  if (a.digest && b.digest && a.digest !== b.digest) return false
  if (a.kind !== 'unknown' && b.kind !== 'unknown' && a.kind !== b.kind) return false
  return Boolean((a.version && a.version === b.version) || (a.commit && a.commit === b.commit) || (a.digest && a.digest === b.digest))
}

function assertDeclaredSourceMatchesReceipt(receiptTarget, declaredTarget, receiptId, createError) {
  if (!receiptTarget || !declaredTarget) return
  const pairs = [
    ['version', '版本'],
    ['commit', '提交'],
    ['digest', '摘要'],
  ]
  for (const [field, label] of pairs) {
    if (nonEmpty(receiptTarget[field]) && nonEmpty(declaredTarget[field]) && receiptTarget[field] !== declaredTarget[field]) {
      throw makeError('SOURCE_MISMATCH', `声明的原证据${label}（${declaredTarget[field]}）与宿主回执 ${receiptId}（${receiptTarget[field]}）不一致。`, createError)
    }
  }
  if (receiptTarget.kind && receiptTarget.kind !== 'unknown' && declaredTarget.kind && declaredTarget.kind !== 'unknown' && receiptTarget.kind !== declaredTarget.kind) {
    throw makeError('SOURCE_MISMATCH', `声明的原证据类型（${declaredTarget.kind}）与宿主回执 ${receiptId}（${receiptTarget.kind}）不一致。`, createError)
  }
}

export function formatVersionLabel(target) {
  if (!target || !target.versionKnown) return '版本不明'
  const parts = []
  if (target.version) parts.push(target.version)
  if (target.commit) parts.push(target.commit.slice(0, 12))
  if (!parts.length && target.digest) parts.push(target.digest.slice(0, 19) + '…')
  return parts.join(' / ') || '版本不明'
}

function resolveSourceEvidence(scopeRaw, topRaw, { spaceId, lookupPriorReceipt, createError, tracker }) {
  const receiptId = nonEmpty(scopeRaw.sourceReceiptId)
    ? scopeRaw.sourceReceiptId.trim()
    : (nonEmpty(topRaw.sourceReceiptId) ? topRaw.sourceReceiptId.trim() : null)
  const declaredTarget = scopeRaw.sourceTarget
    ? normalizeTargetSummary(scopeRaw.sourceTarget, createError, tracker)
    : (topRaw.sourceTarget ? normalizeTargetSummary(topRaw.sourceTarget, createError, tracker) : null)
  const declaredEnv = scopeRaw.sourceEnvironment !== undefined
    ? normalizeEnv(scopeRaw.sourceEnvironment, createError, tracker)
    : (topRaw.sourceEnvironment !== undefined ? normalizeEnv(topRaw.sourceEnvironment, createError, tracker) : null)
  const declaredVerdict = nonEmpty(scopeRaw.sourceVerdict)
    ? scopeRaw.sourceVerdict.trim().toLowerCase()
    : (nonEmpty(topRaw.sourceVerdict) ? topRaw.sourceVerdict.trim().toLowerCase() : null)
  const declaredLimited = typeof scopeRaw.sourceConclusionLimited === 'boolean'
    ? scopeRaw.sourceConclusionLimited
    : (typeof topRaw.sourceConclusionLimited === 'boolean' ? topRaw.sourceConclusionLimited : false)

  if (receiptId && typeof lookupPriorReceipt === 'function') {
    const receipt = lookupPriorReceipt(receiptId)
    if (!receipt) {
      throw makeError('SOURCE_MISMATCH', `引用的原证据回执（${receiptId}）不存在，无法核实复用来源。`, createError)
    }
    if (spaceId && receipt.spaceId && receipt.spaceId !== spaceId) {
      throw makeError('SOURCE_MISMATCH', `引用的原证据回执（${receiptId}）不属于当前空间，拒绝跨空间复用。`, createError)
    }
    const ver = receipt.verification ?? null
    const receiptTarget = ver?.target ? normalizeTargetSummary(ver.target, createError, tracker) : normalizeTargetSummary({ kind: 'unknown' }, createError, tracker)
    assertDeclaredSourceMatchesReceipt(receiptTarget, declaredTarget, receiptId, createError)
    return {
      sourceReceiptId: receiptId,
      sourceProvenance: 'host-receipt',
      originalVersion: receiptTarget,
      sourceEnvironment: ver?.environment ? normalizeEnv(ver.environment, createError, tracker) : declaredEnv,
      sourceVerdict: nonEmpty(ver?.effectiveVerdict) ? ver.effectiveVerdict.toLowerCase() : (nonEmpty(ver?.observedVerdict) ? ver.observedVerdict.toLowerCase() : null),
      sourceConclusionLimited: ver?.conclusionLimited === true,
    }
  }

  return {
    sourceReceiptId: receiptId,
    sourceProvenance: receiptId ? 'declared-ref' : 'declared',
    originalVersion: declaredTarget ?? { kind: 'unknown', version: null, commit: null, digest: null, label: null, versionKnown: false },
    sourceEnvironment: declaredEnv,
    sourceVerdict: declaredVerdict,
    sourceConclusionLimited: declaredLimited,
  }
}

function evaluateSourceValidity(source, targetVersion) {
  if (source.sourceProvenance !== 'host-receipt') {
    return {
      status: 'uncertain',
      detail: `缺少可信宿主回执佐证（来源：${source.sourceProvenance}），仅自称旧版通过不能作为已核实复用依据，必须补测。`,
    }
  }
  if (!source.originalVersion?.versionKnown) {
    return { status: 'invalid', detail: '原证据版本不明，不能复用为特定版本依据，必须补测。' }
  }
  if (!targetVersion?.versionKnown) {
    return { status: 'invalid', detail: '目标版本不明，无法确认复用适用性，必须补测。' }
  }
  if (source.sourceConclusionLimited) {
    return { status: 'invalid', detail: '原证据本身结论受限，不能直接复用为通过依据，需补测。' }
  }
  if (!source.sourceVerdict) {
    return { status: 'uncertain', detail: '缺少原证据结论，无法确认原观察通过，需补测。' }
  }
  if (!REUSE_PASS_VERDICT_RE.test(source.sourceVerdict)) {
    return { status: 'invalid', detail: `原证据结论为 ${source.sourceVerdict}（非通过观察），保留历史记录但不复用，需补测。` }
  }
  return { status: 'unchanged', detail: `原证据 ${formatVersionLabel(source.originalVersion)} 为有效通过观察（来源：${source.sourceProvenance}）。` }
}

function pathMatchesPrefixes(changedPaths, prefixes) {
  if (!changedPaths?.length || !prefixes?.length) return []
  const hits = []
  for (const changed of changedPaths) {
    const normChanged = changed.replace(/^\.?\//, '')
    for (const prefix of prefixes) {
      const normPrefix = prefix.replace(/^\.?\//, '')
      if (normPrefix && (normChanged === normPrefix || normChanged.startsWith(normPrefix))) {
        hits.push(changed)
        break
      }
    }
  }
  return [...new Set(hits)]
}

function evaluateChangeFactor(scope, scopeRaw, topRaw, changedScopes, changedPaths, relevantPaths, sharedPaths) {
  const sharedChange = topRaw.sharedChange === true || scopeRaw.sharedChange === true
  const rawStatus = nonEmpty(scopeRaw.impactStatus)
    ? scopeRaw.impactStatus.trim().toLowerCase()
    : (nonEmpty(topRaw.impactStatus) ? topRaw.impactStatus.trim().toLowerCase() : null)
  if (rawStatus !== null && !IMPACT_STATUSES.has(rawStatus)) {
    return { status: 'uncertain', detail: '变更影响状态无效，按不确定范围补测。' }
  }

  // Real change signals always override affected:false so shared/direct impacts cannot be hidden.
  if (sharedChange) {
    return { status: 'changed', detail: '存在共享变更（sharedChange=true），影响该范围，需补测。' }
  }
  if (changedScopes && changedScopes.some(s => s.toLowerCase() === scope.toLowerCase())) {
    return { status: 'changed', detail: `变更范围直接包含 ${scope}，需补测。` }
  }
  const sharedHits = pathMatchesPrefixes(changedPaths, sharedPaths)
  if (sharedHits.length > 0) {
    return { status: 'changed', detail: `命中共享变更路径（${sharedHits.slice(0, 3).join('、')}），需补测。` }
  }
  const directHits = pathMatchesPrefixes(changedPaths, relevantPaths)
  if (directHits.length > 0) {
    return { status: 'changed', detail: `命中受影响路径（${directHits.slice(0, 3).join('、')}），需补测。` }
  }
  if (scopeRaw.affected === true) {
    return { status: 'changed', detail: `已标记 ${scope} 受本次变更影响，需补测。` }
  }
  if (rawStatus === 'unknown' || rawStatus === 'uncertain') {
    return { status: 'uncertain', detail: '变更影响无法确认，按不确定范围补测。' }
  }
  if (scopeRaw.affected === false) {
    return { status: 'unchanged', detail: `已确认本次变更未影响 ${scope}。` }
  }
  if (changedScopes !== null || changedPaths !== null) {
    const label = changedScopes?.length
      ? `仅变更 ${changedScopes.join('、')}`
      : (changedPaths?.length ? `仅变更 ${changedPaths.slice(0, 3).join('、')}` : '无变更')
    return { status: 'unchanged', detail: `${label}，未波及 ${scope}。` }
  }
  return { status: 'uncertain', detail: '未提供变更影响依据，按不确定范围补测。' }
}

function evaluateDependencyFactor(scopeRaw, topRaw, relevantDeps, createError, tracker) {
  const flag = scopeRaw.dependencyChanged !== undefined ? scopeRaw.dependencyChanged : topRaw.dependencyChanged
  const sourceDeps = scopeRaw.sourceDependencies !== undefined
    ? normalizeDeps(scopeRaw.sourceDependencies, createError, tracker)
    : (topRaw.sourceDependencies !== undefined ? normalizeDeps(topRaw.sourceDependencies, createError, tracker) : null)
  const targetDeps = scopeRaw.targetDependencies !== undefined
    ? normalizeDeps(scopeRaw.targetDependencies, createError, tracker)
    : (topRaw.targetDependencies !== undefined ? normalizeDeps(topRaw.targetDependencies, createError, tracker) : null)

  if (sourceDeps !== null && targetDeps !== null) {
    const keys = relevantDeps && relevantDeps.length > 0
      ? relevantDeps
      : [...new Set([...Object.keys(sourceDeps), ...Object.keys(targetDeps)])].sort()
    const diffs = []
    for (const key of keys) {
      const before = sourceDeps[key] ?? null
      const after = targetDeps[key] ?? null
      if (before !== after) diffs.push(`${key}: ${before ?? '无'} → ${after ?? '无'}`)
    }
    if (diffs.length > 0) {
      return { status: 'changed', detail: `相关依赖发生变化（${diffs.slice(0, 4).join('；')}），需补测。` }
    }
    if (flag === true) return { status: 'changed', detail: '已标记依赖变化，需补测。' }
    if (flag === 'unknown') return { status: 'uncertain', detail: '依赖影响待确认，需补测。' }
    return { status: 'unchanged', detail: '相关依赖版本一致。' }
  }

  if (flag === true) return { status: 'changed', detail: '已标记依赖变化，需补测。' }
  if (flag === 'unknown') return { status: 'uncertain', detail: '依赖影响无法确认，需补测。' }
  if (sourceDeps !== null || targetDeps !== null) {
    return { status: 'uncertain', detail: '依赖对照信息不全（缺少旧版或新版快照），需补测。' }
  }
  if (flag === false) return { status: 'unchanged', detail: '已确认依赖未变化。' }
  return { status: 'uncertain', detail: '未提供依赖对照或确认，按不确定范围补测。' }
}

function evaluateEnvironmentFactor(sourceEnv, targetEnv, scopeRaw, topRaw) {
  const flag = scopeRaw.environmentChanged !== undefined ? scopeRaw.environmentChanged : topRaw.environmentChanged
  if (sourceEnv !== null && targetEnv !== null) {
    if (typeof sourceEnv === 'string' && typeof targetEnv === 'string') {
      if (sourceEnv !== targetEnv) {
        return { status: 'changed', detail: `验证环境变化（${sourceEnv} → ${targetEnv}），需补测。` }
      }
      if (flag === true) return { status: 'changed', detail: '已标记环境变化，需补测。' }
      if (flag === 'unknown') return { status: 'uncertain', detail: '环境兼容性待确认，需补测。' }
      return { status: 'unchanged', detail: `验证环境一致（${targetEnv}）。` }
    }
    if (typeof sourceEnv === 'object' && typeof targetEnv === 'object') {
      const keys = [...new Set([...Object.keys(sourceEnv), ...Object.keys(targetEnv)])].sort()
      const diffs = []
      for (const key of keys) {
        if (sourceEnv[key] !== targetEnv[key]) {
          diffs.push(`${key}: ${sourceEnv[key] ?? '无'} → ${targetEnv[key] ?? '无'}`)
        }
      }
      if (diffs.length > 0) {
        return { status: 'changed', detail: `验证环境变化（${diffs.slice(0, 4).join('；')}），需补测。` }
      }
      if (flag === true) return { status: 'changed', detail: '已标记环境变化，需补测。' }
      if (flag === 'unknown') return { status: 'uncertain', detail: '环境兼容性待确认，需补测。' }
      return { status: 'unchanged', detail: '验证环境键值一致。' }
    }
    return { status: 'changed', detail: '验证环境描述结构不一致，无法确认等价，需补测。' }
  }
  if (flag === true) return { status: 'changed', detail: '已标记环境变化，需补测。' }
  if (flag === 'unknown') return { status: 'uncertain', detail: '环境兼容性无法确认，需补测。' }
  if (sourceEnv !== null || targetEnv !== null) {
    return { status: 'uncertain', detail: '环境对照信息不全（缺少旧版或新版环境），需补测。' }
  }
  if (flag === false) return { status: 'unchanged', detail: '已确认环境未变化。' }
  return { status: 'uncertain', detail: '未记录验证环境对照，按不确定范围补测。' }
}

function evaluateAcceptanceFactor(scopeRaw, topRaw, createError, tracker) {
  const flag = scopeRaw.acceptanceChanged !== undefined ? scopeRaw.acceptanceChanged : topRaw.acceptanceChanged
  const sourceAcc = scopeRaw.sourceAcceptance !== undefined
    ? normalizeStringList(scopeRaw.sourceAcceptance, 'sourceAcceptance', createError, tracker)
    : (topRaw.sourceAcceptance !== undefined ? normalizeStringList(topRaw.sourceAcceptance, 'sourceAcceptance', createError, tracker) : null)
  const targetAcc = scopeRaw.targetAcceptance !== undefined
    ? normalizeStringList(scopeRaw.targetAcceptance, 'targetAcceptance', createError, tracker)
    : (topRaw.targetAcceptance !== undefined ? normalizeStringList(topRaw.targetAcceptance, 'targetAcceptance', createError, tracker) : null)

  if (sourceAcc !== null && targetAcc !== null) {
    const sourceSet = new Set(sourceAcc)
    const targetSet = new Set(targetAcc)
    const added = targetAcc.filter(item => !sourceSet.has(item))
    const removed = sourceAcc.filter(item => !targetSet.has(item))
    if (added.length > 0 || removed.length > 0) {
      const parts = []
      if (added.length > 0) parts.push(`新增 ${added.slice(0, 3).join('、')}`)
      if (removed.length > 0) parts.push(`变更/移除 ${removed.slice(0, 3).join('、')}`)
      return { status: 'changed', detail: `验收要求变化（${parts.join('；')}），需补测。` }
    }
    if (flag === true) return { status: 'changed', detail: '已标记验收要求变化，需补测。' }
    if (flag === 'unknown') return { status: 'uncertain', detail: '验收要求差异待确认，需补测。' }
    return { status: 'unchanged', detail: '验收要求一致。' }
  }
  if (flag === true) return { status: 'changed', detail: '已标记验收要求变化，需补测。' }
  if (flag === 'unknown') return { status: 'uncertain', detail: '验收要求无法确认，需补测。' }
  if (sourceAcc !== null || targetAcc !== null) {
    return { status: 'uncertain', detail: '验收要求对照不全（缺少旧版或新版要求），需补测。' }
  }
  if (flag === false) return { status: 'unchanged', detail: '已确认验收要求未变化。' }
  return { status: 'uncertain', detail: '未提供验收要求对照或确认，按不确定范围补测。' }
}

function normalizeContention(value) {
  if (value === true) return 'high'
  if (value === false || value === undefined || value === null || value === '') return 'none'
  const norm = String(value).trim().toLowerCase()
  return CONTENTION_LEVELS.has(norm) ? norm : 'high'
}

function evaluateInFlightItem(rawItem, scopeDecisions, { spaceId, executionStore, createError, tracker }) {
  if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
    throw makeError('INVALID_REUSE_ASSESSMENT', 'inFlight 条目必须是对象。', createError)
  }
  const executionId = nonEmpty(rawItem.executionId) ? rawItem.executionId.trim() : null
  let verifiedByHost = false
  let hostExecutionStatus = null
  let hostIssueKey = null
  let hostTargetVersion = null
  if (executionId && executionStore && typeof executionStore.getById === 'function') {
    const row = executionStore.getById(executionId)
    if (!row) {
      throw makeError('SOURCE_MISMATCH', `引用的在途执行记录（${executionId}）不存在。`, createError)
    }
    if (spaceId && row.spaceId !== spaceId) {
      throw makeError('SOURCE_MISMATCH', `引用的在途执行记录（${executionId}）不属于当前空间。`, createError)
    }
    verifiedByHost = true
    hostExecutionStatus = row.status ?? null
    hostIssueKey = row.issueKey ?? null
    hostTargetVersion = row.verificationTarget?.version ?? row.verificationTarget?.commit ?? null
  }

  const taskId = rawItem.taskId ? sanitizeText(rawItem.taskId, 120, tracker) : null
  const label = rawItem.label ? sanitizeText(rawItem.label, 200, tracker) : null
  const scope = rawItem.scope ? sanitizeText(rawItem.scope, 80, tracker) : null
  const targetVersion = rawItem.targetVersion ? sanitizeText(rawItem.targetVersion, 200, tracker) : hostTargetVersion
  const rawValue = nonEmpty(rawItem.value) ? rawItem.value.trim().toLowerCase() : 'low'
  if (!VALUE_LEVELS.has(rawValue)) throw makeError('INVALID_REUSE_ASSESSMENT', '在途验证 value 必须是 high、medium、low 或 none。', createError)
  const rawCost = nonEmpty(rawItem.remainingCost) ? rawItem.remainingCost.trim().toLowerCase() : 'medium'
  if (!COST_LEVELS.has(rawCost)) throw makeError('INVALID_REUSE_ASSESSMENT', '在途验证 remainingCost 必须是 low、medium 或 high。', createError)
  const contention = normalizeContention(rawItem.resourceContention)
  const competingWith = normalizeStringList(rawItem.competingWith, 'competingWith', createError, tracker, { maxItems: 10, maxItemLen: 120 }) ?? []
  const note = rawItem.reason ? sanitizeText(rawItem.reason, 300, tracker) : null
  const matchedScope = scope ? scopeDecisions.get(scope.toLowerCase()) ?? null : null
  const scopeDecision = matchedScope?.decision ?? null

  let disposition
  let dispositionReason
  if (rawValue === 'none') {
    disposition = 'stop'
    dispositionReason = '旧验证已无剩余保留价值，停止以释放资源与注意力。'
  } else if (contention === 'high' && (rawValue !== 'high' || rawCost !== 'low')) {
    disposition = 'stop'
    dispositionReason = `存在高资源竞争${competingWith.length ? '（' + competingWith.join('、') + '）' : ''}且继续成本为 ${rawCost}/价值为 ${rawValue}，停止旧验证并让位给新版本补测。`
  } else if (rawValue === 'high' && (contention !== 'high' || rawCost === 'low')) {
    disposition = 'continue'
    dispositionReason = `旧验证价值高且${contention === 'high' ? '剩余成本低即将完成' : '无高资源竞争'}，可继续完成并仅保留为旧版 ${targetVersion ?? '不明'} 观察。`
  } else if (rawValue === 'medium' && contention !== 'high' && rawCost === 'low') {
    disposition = 'continue'
    dispositionReason = `旧验证价值中等、剩余成本低且无高资源竞争，可继续收尾并仅归档为旧版 ${targetVersion ?? '不明'} 观察。`
  } else if (scopeDecision === 'retest' && (rawValue === 'low' || rawCost === 'high')) {
    disposition = 'stop'
    dispositionReason = `所属范围（${scope}）已需在新版本补测，继续旧版验证价值为 ${rawValue}、剩余成本为 ${rawCost}，建议停止。`
  } else if (scopeDecision === 'reuse' && rawCost === 'low' && contention === 'none') {
    disposition = 'continue'
    dispositionReason = `所属范围（${scope}）可跨版本复用且剩余成本低、无资源竞争，继续完成并归档为旧版 ${targetVersion ?? '不明'} 观察。`
  } else {
    disposition = 'stop'
    dispositionReason = `综合价值（${rawValue}）、剩余成本（${rawCost}）与资源竞争（${contention}），停止旧验证避免浪费。`
  }

  return {
    executionId,
    taskId,
    label,
    scope,
    targetVersion,
    value: rawValue,
    remainingCost: rawCost,
    resourceContention: contention,
    competingWith,
    scopeDecision,
    disposition,
    dispositionReason: note ? `${dispositionReason} 补充：${note}` : dispositionReason,
    verifiedByHost,
    ...(hostExecutionStatus ? { executionStatus: hostExecutionStatus } : {}),
    ...(hostIssueKey ? { issueKey: hostIssueKey } : {}),
  }
}

export function assessVerificationReuse(rawReuse, {
  target = null,
  environment = null,
  spaceId = null,
  lookupPriorReceipt = null,
  executionStore = null,
  createError = defaultCreateError,
} = {}) {
  if (!rawReuse || typeof rawReuse !== 'object' || Array.isArray(rawReuse)) {
    throw makeError('INVALID_REUSE_ASSESSMENT', 'reuse 必须是对象。', createError)
  }
  const tracker = { redacted: false }
  const declaredTarget = rawReuse.target ? normalizeTargetSummary(rawReuse.target, createError, tracker) : null
  const outerTarget = target ? normalizeTargetSummary(target, createError, tracker) : null
  if (declaredTarget && outerTarget) {
    for (const [field, label] of [['version', '版本'], ['commit', '提交'], ['digest', '摘要']]) {
      if (declaredTarget[field] && outerTarget[field] && declaredTarget[field] !== outerTarget[field]) {
        throw makeError('SUBJECT_MISMATCH', `reuse 目标${label}（${declaredTarget[field]}）与受验目标（${outerTarget[field]}）不一致。`, createError)
      }
    }
    if (declaredTarget.kind !== 'unknown' && outerTarget.kind !== 'unknown' && declaredTarget.kind !== outerTarget.kind) {
      throw makeError('SUBJECT_MISMATCH', `reuse 目标类型（${declaredTarget.kind}）与受验目标类型（${outerTarget.kind}）不一致。`, createError)
    }
  }
  const targetVersion = declaredTarget && outerTarget
    ? {
        kind: outerTarget.kind !== 'unknown' ? outerTarget.kind : declaredTarget.kind,
        version: outerTarget.version ?? declaredTarget.version,
        commit: outerTarget.commit ?? declaredTarget.commit,
        digest: outerTarget.digest ?? declaredTarget.digest,
        label: outerTarget.label ?? declaredTarget.label,
        versionKnown: outerTarget.versionKnown,
      }
    : (outerTarget ?? declaredTarget ?? { kind: 'unknown', version: null, commit: null, digest: null, label: null, versionKnown: false })
  const defaultTargetEnv = rawReuse.targetEnvironment !== undefined
    ? normalizeEnv(rawReuse.targetEnvironment, createError, tracker)
    : (environment !== undefined && environment !== null ? normalizeEnv(environment, createError, tracker) : null)

  if (!Array.isArray(rawReuse.scopes) || rawReuse.scopes.length === 0) {
    throw makeError('INVALID_REUSE_ASSESSMENT', 'reuse.scopes 必须是非空数组。', createError)
  }
  if (rawReuse.scopes.length > MAX_ITEMS) {
    throw makeError('INVALID_REUSE_ASSESSMENT', 'reuse.scopes 条数超过上限（' + MAX_ITEMS + '）。', createError)
  }

  const changedScopes = normalizeStringList(rawReuse.changedScopes, 'changedScopes', createError, tracker)
  const changedPaths = normalizeStringList(rawReuse.changedPaths, 'changedPaths', createError, tracker, { maxItems: 50, maxItemLen: 260 })
  const seenScopes = new Set()
  const scopeEntries = []
  const scopeDecisions = new Map()

  for (const item of rawReuse.scopes) {
    const scopeRaw = typeof item === 'string' ? { scope: item } : item
    if (!scopeRaw || typeof scopeRaw !== 'object' || Array.isArray(scopeRaw) || !nonEmpty(scopeRaw.scope)) {
      throw makeError('INVALID_REUSE_ASSESSMENT', '每个 reuse.scopes 条目必须包含非空 scope 名称。', createError)
    }
    const scopeName = sanitizeText(scopeRaw.scope, 80, tracker)
    const scopeKey = scopeName.toLowerCase()
    if (seenScopes.has(scopeKey)) {
      throw makeError('INVALID_REUSE_ASSESSMENT', `reuse.scopes 存在重复范围：${scopeName}`, createError)
    }
    seenScopes.add(scopeKey)

    const source = resolveSourceEvidence(scopeRaw, rawReuse, { spaceId, lookupPriorReceipt, createError, tracker })
    const targetEnv = scopeRaw.targetEnvironment !== undefined
      ? normalizeEnv(scopeRaw.targetEnvironment, createError, tracker)
      : defaultTargetEnv
    const relevantDeps = normalizeStringList(scopeRaw.relevantDependencies, 'relevantDependencies', createError, tracker)
    const relevantPaths = normalizeStringList(scopeRaw.relevantPaths, 'relevantPaths', createError, tracker, { maxItems: 30, maxItemLen: 200 })
    const sharedPaths = normalizeStringList(scopeRaw.sharedPaths, 'sharedPaths', createError, tracker, { maxItems: 30, maxItemLen: 200 })
    const note = scopeRaw.reason ? sanitizeText(scopeRaw.reason, 400, tracker) : null

    const factors = {
      sourceValidity: evaluateSourceValidity(source, targetVersion),
      change: evaluateChangeFactor(scopeName, scopeRaw, rawReuse, changedScopes, changedPaths, relevantPaths, sharedPaths),
      dependency: evaluateDependencyFactor(scopeRaw, rawReuse, relevantDeps, createError, tracker),
      environment: evaluateEnvironmentFactor(source.sourceEnvironment, targetEnv, scopeRaw, rawReuse),
      acceptance: evaluateAcceptanceFactor(scopeRaw, rawReuse, createError, tracker),
    }

    const factorList = [factors.sourceValidity, factors.change, factors.dependency, factors.environment, factors.acceptance]
    const allUnchanged = factorList.every(factor => factor.status === 'unchanged')
    const hasUncertain = factorList.some(factor => factor.status === 'uncertain')
    const decision = allUnchanged ? 'reuse' : 'retest'
    const reasons = allUnchanged
      ? [`保留旧版 ${formatVersionLabel(source.originalVersion)} 观察（不冒充 ${formatVersionLabel(targetVersion)} 新实测）：变更未波及且依赖、环境、验收要求均未变化。`, ...(note ? [note] : [])]
      : [...factorList.filter(factor => factor.status !== 'unchanged').map(factor => factor.detail), ...(note ? [note] : [])]

    const entry = {
      scope: scopeName,
      decision,
      reused: decision === 'reuse',
      uncertain: !allUnchanged && hasUncertain,
      isFreshMeasurement: false,
      evidenceStatus: decision === 'reuse' ? 'reused-observation' : 'retest-required',
      originalVersion: source.originalVersion,
      targetVersion,
      sourceReceiptId: source.sourceReceiptId,
      sourceProvenance: source.sourceProvenance,
      sameVersion: versionsEqual(source.originalVersion, targetVersion),
      factors,
      reasons,
    }
    scopeEntries.push(entry)
    scopeDecisions.set(scopeKey, entry)
  }

  const inFlightRaw = rawReuse.inFlight === undefined || rawReuse.inFlight === null ? [] : rawReuse.inFlight
  if (!Array.isArray(inFlightRaw)) throw makeError('INVALID_REUSE_ASSESSMENT', 'inFlight 必须是数组。', createError)
  if (inFlightRaw.length > MAX_ITEMS) throw makeError('INVALID_REUSE_ASSESSMENT', 'inFlight 条数超过上限（' + MAX_ITEMS + '）。', createError)
  const inFlight = inFlightRaw.map(item => evaluateInFlightItem(item, scopeDecisions, { spaceId, executionStore, createError, tracker }))

  const reusedScopes = scopeEntries.filter(s => s.decision === 'reuse').map(s => s.scope)
  const retestScopes = scopeEntries.filter(s => s.decision === 'retest').map(s => s.scope)
  const uncertainScopes = scopeEntries.filter(s => s.uncertain).map(s => s.scope)
  const firstSource = scopeEntries[0]
  const sourceProvenances = [...new Set(scopeEntries.map(s => s.sourceProvenance))]
  const sourceProvenance = sourceProvenances.length === 1 ? sourceProvenances[0] : 'mixed'

  return {
    isFreshMeasurement: false,
    nonFreshDisclaimer: NON_FRESH_DISCLAIMER,
    sourceReceiptId: firstSource.sourceReceiptId,
    sourceProvenance,
    originalVersion: firstSource.originalVersion,
    targetVersion,
    changedScopes: changedScopes ?? [],
    sharedChange: rawReuse.sharedChange === true,
    ...(changedPaths?.length ? { changedPaths } : {}),
    scopes: scopeEntries,
    reusedScopes,
    retestScopes,
    uncertainScopes,
    allReusable: retestScopes.length === 0 && reusedScopes.length > 0,
    inFlight,
    redacted: tracker.redacted,
  }
}

export function reuseSummaryLine(reuse) {
  if (!reuse) return ''
  const parts = [`原版 ${formatVersionLabel(reuse.originalVersion)} → 目标 ${formatVersionLabel(reuse.targetVersion)}`]
  parts.push(reuse.reusedScopes?.length ? `复用：${reuse.reusedScopes.join('、')}` : '复用：无')
  parts.push(reuse.retestScopes?.length ? `补测：${reuse.retestScopes.join('、')}` : '补测：无')
  if (reuse.inFlight?.length) {
    const cont = reuse.inFlight.filter(i => i.disposition === 'continue').length
    const stop = reuse.inFlight.filter(i => i.disposition === 'stop').length
    parts.push(`在途：继续 ${cont} / 停止 ${stop}`)
  }
  return parts.join(' · ') + '（不冒充新实测）'
}

export function reuseBadgeText(reuse) {
  if (!reuse) return ''
  const r = reuse.reusedScopes?.length ?? 0
  const t = reuse.retestScopes?.length ?? 0
  return t > 0 ? `复用 ${r}/补测 ${t} · 非新实测` : `复用 ${r} · 非新实测`
}

export function reuseNoticeLines(reuse) {
  if (!reuse) return []
  const lines = [
    `跨版本复用：${reuseSummaryLine(reuse)}`,
    `非新实测声明：${reuse.nonFreshDisclaimer ?? NON_FRESH_DISCLAIMER}`,
  ]
  for (const s of reuse.scopes ?? []) {
    const label = s.decision === 'reuse' ? '复用旧观察' : '需补测'
    lines.push(`- ${s.scope}［${label} · 原版 ${formatVersionLabel(s.originalVersion)} · 来源 ${s.sourceProvenance}］：${(s.reasons ?? []).join(' ')}`)
  }
  for (const task of reuse.inFlight ?? []) {
    const id = task.executionId ?? task.taskId ?? task.label ?? task.scope ?? '旧任务'
    const action = task.disposition === 'continue' ? '继续' : '停止'
    lines.push(`- 在途 ${id}［${action}］：${task.dispositionReason}`)
  }
  return lines
}

export function reuseMarkdownLines(reuse) {
  if (!reuse) return []
  const provenanceNote = reuse.sourceProvenance === 'host-receipt' ? '' : '；未核实来源，不得作为已核实复用依据'
  const lines = [
    '',
    '**跨版本复用与补测判断**',
    `- 原证据版本：${formatVersionLabel(reuse.originalVersion)}（来源：${reuse.sourceProvenance}${reuse.sourceReceiptId ? ' · 回执 ' + reuse.sourceReceiptId : ''}${provenanceNote}）`,
    `- 目标版本：${formatVersionLabel(reuse.targetVersion)}`,
    `- 声明：${reuse.nonFreshDisclaimer ?? NON_FRESH_DISCLAIMER}`,
    `- 汇总：复用 ${reuse.reusedScopes?.length ? reuse.reusedScopes.join('、') : '无'}；补测 ${reuse.retestScopes?.length ? reuse.retestScopes.join('、') : '无'}${reuse.uncertainScopes?.length ? '（含不确定：' + reuse.uncertainScopes.join('、') + '）' : ''}`,
  ]
  for (const s of reuse.scopes ?? []) {
    const label = s.decision === 'reuse' ? '复用旧观察（非新实测）' : '需补测'
    lines.push(`- 范围 ${s.scope}：${label} · 原版 ${formatVersionLabel(s.originalVersion)} → 目标 ${formatVersionLabel(s.targetVersion)} · 理由：${(s.reasons ?? []).join(' ')}`)
  }
  if (reuse.inFlight?.length) {
    lines.push('', '**在途验证去留**')
    for (const task of reuse.inFlight) {
      const id = task.executionId ?? task.taskId ?? task.label ?? task.scope ?? '旧任务'
      const action = task.disposition === 'continue' ? '继续' : '停止'
      lines.push(`- ${id}（范围：${task.scope ?? '未注明'}，旧版：${task.targetVersion ?? '不明'}，价值：${task.value}，剩余成本：${task.remainingCost}，资源竞争：${task.resourceContention}）→ ${action}：${task.dispositionReason}`)
    }
  }
  return lines
}
