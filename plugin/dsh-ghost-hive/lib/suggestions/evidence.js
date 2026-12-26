import { redactSensitiveText } from '../redact.js'

/**
 * Read-only failure/blocker evidence collection from durable Hive ledgers.
 * No mechanical repetition threshold is applied here: a single failure is a
 * valid piece of evidence, and repetition only labels a group as recurring.
 */

export const SUGGESTION_CATEGORIES = ['docs', 'environment', 'tool', 'skill']

export const SUGGESTION_CATEGORY_LABELS = { docs: '资料', environment: '环境', tool: '工具', skill: 'Skill' }

const CATEGORY_ALIASES = new Map([
  ['docs', 'docs'], ['doc', 'docs'], ['documentation', 'docs'], ['资料', 'docs'], ['文档', 'docs'],
  ['environment', 'environment'], ['env', 'environment'], ['环境', 'environment'],
  ['tool', 'tool'], ['tools', 'tool'], ['工具', 'tool'],
  ['skill', 'skill'], ['skills', 'skill'], ['技能', 'skill'],
])

export function normalizeSuggestionCategory(value) {
  if (typeof value !== 'string') return null
  return CATEGORY_ALIASES.get(value.trim().toLowerCase()) ?? null
}

export function inferCategoryHint(text) {
  const lower = String(text ?? '').toLowerCase()
  if (/skill|技能/.test(lower)) return 'skill'
  if (/文档|资料|契约不明|缺少.*契约|契约文档|说明缺失|验收标准不清/.test(lower)) return 'docs'
  if (/环境|网络|凭据|证书|权限不足|依赖缺失|离线|econn|enotfound|etimedout|环境变量/.test(lower)) return 'environment'
  return 'tool'
}

function isText(value) { return typeof value === 'string' && value.trim() !== '' }
function textOf(value) { return isText(value) ? value.trim() : '' }
function detailText(item) {
  if (isText(item?.detail)) return item.detail.trim()
  if (isText(item?.summary)) return item.summary.trim()
  if (item?.detail && typeof item.detail === 'object') {
    try { return JSON.stringify(item.detail).slice(0, 400) } catch { return '' }
  }
  return ''
}
function listFrom(explicit, storeLike, method) {
  if (Array.isArray(explicit)) return explicit
  if (storeLike && typeof storeLike[method] === 'function') return storeLike[method]() ?? []
  return []
}

/**
 * Collect verifiable failure/blocker items scoped to ONE space (and optionally
 * ONE bound repository). Every item carries a deterministic key derived from
 * the real ledger record identity plus its kind/entry identity, so a later
 * proposal can prove every cited key exists in the live ledgers.
 */
export function collectFailureEvidence({
  spaceId, repoKey = null,
  intakeStore = null, executionStore = null, reviewStore = null, offlineStore = null,
  intakes = null, executions = null, reviews = null, offlineEpisodes = null,
} = {}) {
  const space = textOf(spaceId)
  if (!space) throw new Error('收集失败证据必须指定空间 ID（spaceId）。')
  const repoFilter = textOf(repoKey) || null
  const byKey = new Map()
  const push = entry => {
    if (!entry || byKey.has(entry.key)) return
    const hintText = `${entry.summary}\n${entry.detail ?? ''}`
    byKey.set(entry.key, {
      key: entry.key,
      source: entry.source,
      type: entry.type,
      categoryHint: inferCategoryHint(hintText),
      spaceId: entry.spaceId,
      repoKey: entry.repoKey,
      number: entry.number,
      issueKey: entry.issueKey,
      recordId: entry.recordId,
      at: entry.at ?? null,
      summary: redactSensitiveText(entry.summary),
      detail: entry.detail == null ? null : redactSensitiveText(entry.detail),
    })
  }
  const inScope = record => {
    if (!record || record.spaceId !== space) return false
    if (repoFilter !== null && record.repoKey !== repoFilter) return false
    return isText(record.repoKey) && Number.isSafeInteger(record.number)
  }

  for (const record of listFrom(executions, executionStore, 'list')) {
    if (!inScope(record)) continue
    const base = { source: 'execution', spaceId: record.spaceId, repoKey: record.repoKey, number: record.number, issueKey: `${record.repoKey}#${record.number}`, recordId: String(record.id) }
    if (isText(record.lastError)) push({ ...base, key: `execution/${record.id}/last-error`, type: 'execution-error', at: record.updatedAt ?? null, summary: `执行失败：${record.lastError.trim()}`, detail: record.lastError.trim() })
    if (isText(record.compaction?.lastError)) push({ ...base, key: `execution/${record.id}/compaction-error`, type: 'compaction-error', at: record.compaction.lastErrorAt ?? record.updatedAt ?? null, summary: `上下文压缩失败：${record.compaction.lastError.trim()}`, detail: record.compaction.lastError.trim() })
    if (record.autoResendBlocked === true) push({ ...base, key: `execution/${record.id}/auto-resend-blocked`, type: 'delivery-blocked', at: record.updatedAt ?? null, summary: `自动补发已阻断${isText(record.lastError) ? '：' + record.lastError.trim() : ''}`, detail: 'autoResendBlocked=true' })
    for (const [index, delivery] of (Array.isArray(record.deliveries) ? record.deliveries : []).entries()) {
      if (!delivery || !(delivery.status === 'rejected' || delivery.status === 'unknown' || isText(delivery.error))) continue
      const idPart = delivery.id ?? index
      push({
        ...base, key: `execution/${record.id}/delivery/${idPart}`, type: `delivery-${delivery.status ?? 'error'}`,
        at: delivery.requestedAt ?? record.updatedAt ?? null,
        summary: `派发回执 ${delivery.status ?? 'unknown'}${isText(delivery.error) ? '：' + delivery.error.trim() : ''}`,
        detail: JSON.stringify({ status: delivery.status ?? null, error: delivery.error ?? null, requestedAt: delivery.requestedAt ?? null }),
      })
    }
  }

  for (const record of listFrom(reviews, reviewStore, 'list')) {
    if (!inScope(record)) continue
    for (const round of Array.isArray(record.rounds) ? record.rounds : []) {
      if (round?.verdict !== 'fail') continue
      const failedTests = (Array.isArray(round.tests) ? round.tests : []).filter(test => Number(test?.exitCode) !== 0)
      const findings = Array.isArray(round.findings) ? round.findings : []
      const parts = [`第 ${round.round} 轮审查未通过`]
      if (failedTests.length > 0) parts.push(`失败测试：${failedTests.map(test => `${test.command} (exit ${test.exitCode})`).join('、')}`)
      const summaries = findings.map(f => textOf(f?.summary)).filter(Boolean)
      if (summaries.length > 0) parts.push(`问题：${summaries.slice(0, 3).join('；')}`)
      push({
        key: `review/${record.id}/round-${round.round}`, source: 'review', type: 'review-fail',
        spaceId: record.spaceId, repoKey: record.repoKey, number: record.number, issueKey: `${record.repoKey}#${record.number}`, recordId: String(record.id),
        at: round.reviewedAt ?? round.submittedAt ?? record.updatedAt ?? null,
        summary: parts.join('；'),
        detail: findings.map(f => `${f?.category ?? ''}：${textOf(f?.summary)}${isText(f?.evidence) ? '（证据：' + f.evidence + '）' : ''}`).join('；') || (failedTests.length ? failedTests.map(t => `${t.command} exit=${t.exitCode}`).join('; ') : '审查未通过'),
      })
    }
  }

  for (const record of listFrom(intakes, intakeStore, 'listTakeovers')) {
    if (!inScope(record)) continue
    const base = { source: 'intake', spaceId: record.spaceId, repoKey: record.repoKey, number: record.number, issueKey: `${record.repoKey}#${record.number}`, recordId: String(record.id) }
    if (record.hold?.active) {
      push({
        ...base, key: `intake/${record.id}/hold`, type: 'external-hold', at: record.hold.at ?? record.updatedAt ?? null,
        summary: `外部核实挂起（${record.hold.code ?? 'hold'}）：${record.hold.reason ?? ''}`,
        detail: String(record.hold.reason ?? ''),
      })
    }
    for (const [index, item] of (Array.isArray(record.activity) ? record.activity : []).entries()) {
      const type = String(item?.type ?? '')
      const idPart = item?.id ?? index
      if (type === 'external-change-check' && isText(item.decision) && item.decision !== 'continue') {
        push({
          ...base, key: `intake/${record.id}/activity/${idPart}`, type: 'external-change-check', at: item.at ?? record.updatedAt ?? null,
          summary: `外部变更核实 ${item.decision}：${item.summary ?? ''}`, detail: textOf(item.summary) || type,
        })
      } else if (/fail|error|block|stall|recover|adjudicat|conflict|offline/i.test(type)) {
        push({
          ...base, key: `intake/${record.id}/activity/${idPart}`, type, at: item.at ?? record.updatedAt ?? null,
          summary: `${type}：${detailText(item) || '无附加说明'}`, detail: detailText(item),
        })
      }
    }
  }

  for (const episode of listFrom(offlineEpisodes, offlineStore, 'list')) {
    if (!inScope(episode)) continue
    const base = { source: 'offline', spaceId: episode.spaceId, repoKey: episode.repoKey, number: episode.number, issueKey: `${episode.repoKey}#${episode.number}`, recordId: String(episode.id) }
    for (const [index, receipt] of (Array.isArray(episode.receipts) ? episode.receipts : []).entries()) {
      if (receipt?.state !== 'failed') continue
      const why = receipt.reason ?? receipt.error ?? receipt.detail ?? ''
      push({
        ...base, key: `offline/${episode.id}/receipt/${receipt.id ?? index}`, type: 'receipt-failed', at: receipt.at ?? episode.updatedAt ?? episode.startedAt ?? null,
        summary: `离线外部回执失败（${receipt.kind ?? 'unknown'}）${why ? '：' + why : ''}`, detail: String(why || episode.reason || ''),
      })
    }
    for (const [index, reconnect] of (Array.isArray(episode.reconnects) ? episode.reconnects : []).entries()) {
      const state = reconnect?.report?.state ?? reconnect?.state ?? null
      if (!state || state === 'ready') continue
      const notes = Array.isArray(reconnect?.notes) ? reconnect.notes.map(textOf).filter(Boolean).join('；') : textOf(reconnect?.notes)
      const why = reconnect?.report?.summary || reconnect?.report?.reason || reconnect?.summary || reconnect?.reason || notes
      push({
        ...base, key: `offline/${episode.id}/reconnect-${index}`, type: 'reconnect-not-ready', at: reconnect.at ?? episode.updatedAt ?? null,
        summary: `恢复重连未就绪（${state}）${why ? '：' + why : ''}`,
        detail: textOf(why) || JSON.stringify(reconnect.report ?? reconnect).slice(0, 400),
      })
    }
  }

  return [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/**
 * Group evidence by normalized failure signature for owner review. Groups are
 * advisory groupings, never filters: singletons (count = 1) are included.
 */
export function analyzeFailureEvidence(items = []) {
  const groups = new Map()
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.key !== 'string') continue
    const signature = String(item.summary ?? '').replace(/\s+/g, ' ').trim()
    const groupKey = `${item.repoKey}|${item.categoryHint}|${signature}`
    const existing = groups.get(groupKey)
    if (existing) {
      existing.items.push(item)
      existing.evidenceKeys.push(item.key)
      existing.count = existing.items.length
      existing.recurring = existing.count >= 2
    } else {
      groups.set(groupKey, {
        groupKey, signature, categoryHint: item.categoryHint, repoKey: item.repoKey,
        count: 1, recurring: false, evidenceKeys: [item.key], items: [item],
      })
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || (a.groupKey < b.groupKey ? -1 : a.groupKey > b.groupKey ? 1 : 0))
}
