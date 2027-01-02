// M3 关键事件向主管汇报（Ghost-Hive #173 / 规格 #184）。
// 只汇报四类关键事件：关键阻塞、契约分歧（拒绝或升级）、联验就绪（当前 pinned 提交全过）、最终交付结论（settled）。
// 普通工具过程、咨询/联调中间往来、日志与未升级的中间失败一律不汇报、不记录台账，详细经过留在原单。
// 投递复用 reminders.js 的原生非唤醒 Agent.inject 通道与 #55 主管解析规则；本模块不重复审批/审计系统，
// 与 #196 批量回传解耦。门禁（Hive 停用 / 空间暂停或归档）或目标校验失败时零投递、零本地写入。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { attemptNoticeDelivery, ensureLiveAgent, nativeNoticeExists, resolveSpaceManagerTarget } from '../reminders.js'
import { resolveJointReadyTarget } from '../coordination/main-issue-session.js'

export const KEY_REPORT_KINDS = ['blocker', 'contract', 'joint-ready', 'delivery']
export const KEY_REPORT_PREFIX = '[HIVE-KEY-REPORT] '
export const KEY_REPORT_SOURCE_KIND = 'hive-key-report'
export const KEY_REPORT_FILE = 'key-reports.json'

const COMMIT_RE = /^[0-9a-f]{40,64}$/i
const TICKET_RE = /^(?:([^/#\s]+)\/)?([^/#\s]+)\/([^/#\s]+)#(\d+)$/
const KIND_LABEL = { blocker: '关键阻塞', contract: '契约分歧', 'joint-ready': '联验就绪', delivery: '交付结论' }

function shortHash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function shortRepoOf(repoKey, fallbackOwner, fallbackRepo) {
  if (fallbackOwner && fallbackRepo) return `${fallbackOwner}/${fallbackRepo}`
  const parts = String(repoKey ?? '').split('/').filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join('/') : String(repoKey ?? '')
}

function issueUrlFor(repoKey, number, fallbackUrl) {
  if (typeof fallbackUrl === 'string' && fallbackUrl.startsWith('http')) return fallbackUrl
  const parts = String(repoKey ?? '').split('/')
  if (parts.length === 3 && parts.every(Boolean)) return `https://${parts[0]}/${parts[1]}/${parts[2]}/issues/${number}`
  return null
}

function uniqueMainsOf(spaceIntakes) {
  const seen = new Map()
  for (const item of spaceIntakes) {
    if (!item?.repoKey || !Number.isSafeInteger(item.number)) continue
    let mainKey = item.repoKey
    let mainNumber = item.number
    if (typeof item.parentKey === 'string') {
      const m = item.parentKey.match(/^(.*)#(\d+)$/)
      if (m) { mainKey = m[1]; mainNumber = Number(m[2]) }
    }
    if (!Number.isSafeInteger(mainNumber) || mainNumber <= 0) continue
    const key = `${mainKey}#${mainNumber}`
    if (!seen.has(key)) {
      const mainIntake = spaceIntakes.find(i => i.repoKey === mainKey && i.number === mainNumber) ?? null
      const shortRepo = shortRepoOf(mainKey, mainIntake?.owner, mainIntake?.repo)
      seen.set(key, { mainKey, mainNumber, repo: mainKey, shortRepo, number: mainNumber, ticket: `${shortRepo}#${mainNumber}`, url: issueUrlFor(mainKey, mainNumber, mainIntake?.url) })
    }
  }
  return [...seen.values()]
}

async function defaultResolvePinned({ jointSource, candidateStore, spaceId, mainKey, mainNumber, repoKey }) {
  if (jointSource && typeof jointSource.pinnedCommit === 'function') {
    const pinned = await jointSource.pinnedCommit({ spaceId, mainKey, mainNumber, repoKey })
    return typeof pinned === 'string' && COMMIT_RE.test(pinned) ? pinned : null
  }
  if (candidateStore && typeof candidateStore.list === 'function') {
    const candidates = candidateStore.list().filter(c => c && c.spaceId === spaceId && c.mainKey === mainKey && c.mainNumber === mainNumber && c.repoKey === repoKey && c.stale !== true)
    if (candidates.length > 0) {
      const prepared = candidates.filter(c => c.status === 'prepared' || c.status === undefined)
      const pool = prepared.length > 0 ? prepared : candidates
      const last = pool[pool.length - 1]
      return typeof last.headCommit === 'string' && COMMIT_RE.test(last.headCommit) ? last.headCommit : null
    }
  }
  return null
}

/**
 * Pure derivation of key-event report candidates from the existing durable ledgers.
 * Never writes files, never injects, never talks to GitHub or a model.
 */
export async function collectKeyReportCandidates({ spaceId = null, store, intakeStore, exchange = null, jointSource = null, mainSettleStore = null, finalMergeStore = null, candidateStore = null, resolvePinned = null }) {
  if (!store || typeof store.listSpaces !== 'function' || !intakeStore || typeof intakeStore.listTakeovers !== 'function') return []
  const allIntakes = intakeStore.listTakeovers()
  const spaces = store.listSpaces({ includeArchived: true }).filter(s => (spaceId === null || s.id === spaceId))
  const pinResolver = typeof resolvePinned === 'function'
    ? resolvePinned
    : args => defaultResolvePinned({ jointSource, candidateStore, ...args })

  const candidates = []
  for (const space of spaces) {
    const spaceIntakes = allIntakes.filter(item => item.spaceId === space.id)
    if (spaceIntakes.length === 0) continue

    // 1) 关键阻塞 + 2) 契约分歧：来自 exchange 已登记的升级记录与契约拒绝结论。
    const exchangeStatus = exchange && typeof exchange.getStatus === 'function' ? exchange.getStatus(space.id) : null
    for (const ex of exchangeStatus?.exchanges ?? []) {
      const match = [ex.ticket, ex.originTicket].map(t => typeof t === 'string' ? t.match(TICKET_RE) : null).find(Boolean) ?? null
      if (!match) continue
      const host = match[1] ?? null
      const owner = match[2]
      const repoName = match[3]
      const number = Number(match[4])
      if (!Number.isSafeInteger(number) || number <= 0) continue
      const ticketRepoKey = host ? `${host}/${owner}/${repoName}` : null
      const intake = spaceIntakes.find(i => i.number === number && typeof i.repoKey === 'string' && (i.repoKey === ticketRepoKey || i.repoKey.toLowerCase().endsWith(`/${owner}/${repoName}`.toLowerCase())))
        ?? spaceIntakes.find(i => i.number === number && i.owner?.toLowerCase() === owner.toLowerCase() && i.repo?.toLowerCase() === repoName.toLowerCase())
        ?? null
      const fullOriginRepoKey = typeof ex.originRepoKey === 'string' && ex.originRepoKey.split('/').length >= 3 ? ex.originRepoKey : null
      const repoKey = intake?.repoKey ?? (fullOriginRepoKey && fullOriginRepoKey.toLowerCase().endsWith(`/${owner}/${repoName}`.toLowerCase()) ? fullOriginRepoKey : null) ?? ticketRepoKey
      if (typeof repoKey !== 'string' || repoKey.split('/').length < 3) continue
      const shortRepo = `${intake?.owner ?? owner}/${intake?.repo ?? repoName}`
      const url = issueUrlFor(repoKey, number, intake?.url)
      const ticket = `${shortRepo}#${number}`
      const base = { spaceId: space.id, spaceName: space.name ?? space.id, repo: repoKey, shortRepo, number, ticket, url }

      if (ex.kind !== 'contract-change' && ex.escalation != null) {
        const escId = ex.escalation.escalationId ?? ex.escalation.reason
        candidates.push({
          ...base,
          kind: 'blocker',
          idempotencyKey: `blocker:${space.id}:${ex.exchangeId}:${escId}`,
          title: `关键阻塞（${ex.escalation.reason}）需要主管处理：${String(ex.message ?? '').slice(0, 200)}`,
          evidence: {
            url,
            refs: [`exchange:${ex.exchangeId}`, `escalation:${escId}`, url].filter(Boolean),
            exchangeId: ex.exchangeId,
            escalationId: escId,
            reason: ex.escalation.reason,
            exchangeKind: ex.kind,
            originTicket: ex.originTicket ?? ticket,
            targetSessionId: ex.targetSessionId ?? null,
          },
        })
      }
      if (ex.kind === 'contract-change' && ex.contract && (ex.contract.status === 'rejected' || ex.escalation != null)) {
        const rejected = ex.contract.status === 'rejected'
        const escId = ex.escalation?.escalationId ?? ex.escalation?.reason ?? 'escalated'
        const contractField = ex.contract.field ?? 'contract'
        candidates.push({
          ...base,
          kind: 'contract',
          idempotencyKey: rejected ? `contract:${space.id}:${ex.exchangeId}:rejected` : `contract:${space.id}:${ex.exchangeId}:escalated:${escId}`,
          title: rejected
            ? `契约分歧（字段 ${contractField} 变更被拒绝）：${String(ex.message ?? '').slice(0, 200)}`
            : `契约分歧（跨范围/跨仓契约变更升级协调）：${String(ex.message ?? '').slice(0, 200)}`,
          evidence: {
            url,
            refs: [`exchange:${ex.exchangeId}`, `contract:${contractField}:${ex.contract.status}`, url].filter(Boolean),
            exchangeId: ex.exchangeId,
            contractField,
            contractStatus: ex.contract.status,
            originalTicket: ex.contract.originalTicket ?? ticket,
            escalationReason: ex.escalation?.reason ?? null,
          },
        })
      }
    }

    // 3) 联验就绪 + 4) 最终交付结论：按空间内主单身份派生。
    for (const main of uniqueMainsOf(spaceIntakes)) {
      if (jointSource && typeof jointSource.listAgreements === 'function') {
        const agreements = jointSource.listAgreements({ spaceId: space.id, mainKey: main.mainKey, mainNumber: main.mainNumber })
        for (const agreement of agreements) {
          const repos = Array.isArray(agreement.repos) ? agreement.repos : []
          if (repos.length === 0 || typeof jointSource.listEvidence !== 'function') continue
          const evidenceList = jointSource.listEvidence({ spaceId: space.id, mainKey: main.mainKey, mainNumber: main.mainNumber, agreementId: agreement.id })
          const matched = []
          let ready = true
          for (const repoKey of repos) {
            const pin = await pinResolver({ spaceId: space.id, mainKey: main.mainKey, mainNumber: main.mainNumber, repoKey })
            if (typeof pin !== 'string' || !COMMIT_RE.test(pin)) { ready = false; break }
            const usable = evidenceList.filter(e => e && e.repoKey === repoKey && e.exitCode === 0 && e.commit === pin)
            if (usable.length === 0) { ready = false; break }
            const latest = usable[usable.length - 1]
            matched.push({ repoKey, commit: pin, evidenceId: latest.id, command: latest.command })
          }
          if (!ready) continue
          const keyMaterial = matched.map(item => `${item.repoKey}@${item.commit}`).join(',')
          candidates.push({
            kind: 'joint-ready',
            idempotencyKey: `joint-ready:${space.id}:${main.mainKey}#${main.mainNumber}:${agreement.jointId}:${agreement.id}:${shortHash(keyMaterial)}`,
            ...main,
            spaceId: space.id,
            spaceName: space.name,
            title: `联验场景 ${agreement.jointId}（${agreement.summary || '联验'}）已在当前固定提交全部通过，可推进审查/交付`,
            evidence: {
              url: main.url,
              refs: [`agreement:${agreement.id}`, `joint:${agreement.jointId}`, ...matched.map(item => `joint-evidence:${item.evidenceId}`), main.url].filter(Boolean),
              agreementId: agreement.id,
              jointId: agreement.jointId,
              summary: agreement.summary ?? null,
              mainTicket: `${main.shortRepo}#${main.mainNumber}`,
              repos: matched,
            },
          })
        }
      }

      if (mainSettleStore && typeof mainSettleStore.getSummary === 'function') {
        const summary = mainSettleStore.getSummary({ spaceId: space.id, mainKey: main.mainKey, mainNumber: main.mainNumber })
        if (summary && summary.status === 'settled' && summary.mainClose?.eventId) {
          const closeEventId = summary.mainClose.eventId
          const repositories = (summary.repos ?? []).map(r => ({
            repoKey: r.repoKey,
            status: r.status,
            prNumber: r.pr?.number ?? null,
            prUrl: r.pr?.url ?? null,
            version: r.deliveredVersion ?? r.approvedVersion ?? null,
          }))
          const prUrls = repositories.map(r => r.prUrl).filter(Boolean)
          candidates.push({
            kind: 'delivery',
            idempotencyKey: `delivery:${space.id}:${main.mainKey}#${main.mainNumber}:${closeEventId}`,
            ...main,
            spaceId: space.id,
            spaceName: space.name,
            title: `主单交付完成并已确认关单：${repositories.map(r => r.repoKey.split('/').slice(-1)[0] + (r.prNumber ? '#' + r.prNumber : '')).join('、') || main.shortRepo}`,
            evidence: {
              url: main.url,
              refs: [`close:${closeEventId}`, ...prUrls, main.url].filter(Boolean),
              summaryId: summary.id,
              mainTicket: `${main.shortRepo}#${main.mainNumber}`,
              mainCloseEventId: closeEventId,
              mainCloseAt: summary.mainClose.at,
              repositories,
              remaining: Array.isArray(summary.remaining) ? summary.remaining : [],
            },
          })
        }
      }

      // 4b) 单仓直提（Q114）最终交付结论：仅汇报已确认合入且确认关单（closed）的终态；
      // approved / 仅 merged 未关单 / superseded 一律不报，以关单事件 id 保持幂等。
      if (finalMergeStore && typeof finalMergeStore.list === 'function') {
        for (const record of finalMergeStore.list()) {
          if (!record || record.spaceId !== space.id || record.status !== 'closed') continue
          const repoKey = record.repoKey
          if (typeof repoKey !== 'string' || repoKey.split('/').length !== 3 || !Number.isSafeInteger(record.number) || record.number <= 0) continue
          const mergeReceipt = [...(record.receipts ?? [])].reverse().find(r => r.phase === 'merge' && r.state === 'confirmed')
          const closeReceipt = [...(record.receipts ?? [])].reverse().find(r => r.phase === 'close' && r.state === 'confirmed')
          if (!record.merge || !record.close?.eventId || !mergeReceipt || mergeReceipt.head !== record.merge.headAfter || !closeReceipt) continue
          const intakeItem = spaceIntakes.find(i => i.repoKey === repoKey && i.number === record.number) ?? null
          const shortRepo = shortRepoOf(repoKey, intakeItem?.owner, intakeItem?.repo)
          const url = issueUrlFor(repoKey, record.number, intakeItem?.url)
          const prUrl = record.merge.prUrl || mergeReceipt.prUrl || null
          const closeEventId = closeReceipt.eventId ?? record.close.eventId
          candidates.push({
            kind: 'delivery',
            idempotencyKey: `delivery:final-merge:${space.id}:${record.id}:${record.close.eventId}`,
            spaceId: space.id,
            spaceName: space.name ?? space.id,
            repo: repoKey,
            shortRepo,
            number: record.number,
            ticket: `${shortRepo}#${record.number}`,
            url,
            title: `单仓工单交付完成并已确认合入关单：${shortRepo}#${record.number}${record.merge.prNumber ? `（PR #${record.merge.prNumber}）` : ''}`,
            evidence: {
              url,
              refs: [...new Set([mergeReceipt.eventId ? `merge:${mergeReceipt.eventId}` : `merge:${record.merge.headAfter}`, `close:${closeEventId}`, prUrl, url].filter(Boolean))],
              mode: 'final-merge',
              finalMergeId: record.id,
              releaseId: record.releaseId,
              candidateCommit: record.approval?.candidateCommit ?? null,
              targetBranch: record.target?.branch ?? null,
              prNumber: record.merge.prNumber ?? null,
              prUrl,
              mergeHeadAfter: record.merge.headAfter,
              mergedAt: record.merge.mergedAt,
              mergeReceiptEventId: mergeReceipt.eventId ?? null,
              closeEventId,
              closedAt: record.close.at,
            },
          })
        }
      }
    }
  }
  return candidates
}

export function formatKeyReportEnvelope(candidate) {
  return KEY_REPORT_PREFIX + JSON.stringify({
    idempotencyKey: candidate.idempotencyKey,
    kind: candidate.kind,
    spaceId: candidate.spaceId,
    spaceName: candidate.spaceName,
    repo: candidate.repo,
    repoKey: candidate.repo,
    shortRepo: candidate.shortRepo,
    number: candidate.number,
    ticket: candidate.ticket,
    url: candidate.url,
    title: candidate.title,
    evidence: candidate.evidence,
  })
}

export function formatKeyReportSummary(candidate) {
  const label = KIND_LABEL[candidate.kind] ?? candidate.kind
  return `[Hive 关键事件·${label}] 空间「${candidate.spaceName}」 ${candidate.ticket}：${candidate.title}（详细经过见原单 ${candidate.url}）`.slice(0, 600)
}

function validCandidate(c) {
  return Boolean(c
    && typeof c.idempotencyKey === 'string' && c.idempotencyKey !== ''
    && KEY_REPORT_KINDS.includes(c.kind)
    && typeof c.spaceId === 'string' && c.spaceId !== ''
    && typeof c.repo === 'string' && c.repo !== ''
    && Number.isSafeInteger(c.number) && c.number > 0
    && typeof c.url === 'string' && c.url !== ''
    && c.evidence && typeof c.evidence === 'object' && c.evidence.url === c.url
    && Array.isArray(c.evidence.refs) && c.evidence.refs.length > 0)
}

function validateLedger(document) {
  if (!document || document.version !== 1 || typeof document.reports !== 'object' || document.reports === null || Array.isArray(document.reports)) {
    throw new Error('dsh-ghost-hive: unsupported key-reports ledger format')
  }
  return document
}

export function createKeyReportingService({
  ctx = null, stateDir, store, intakeStore, exchange = null, jointSource = null, mainSettleStore = null,
  finalMergeStore = null, candidateStore = null, managerHandoverStore = null, lifecycle = null, workspaceRegistry = null, resolvePinned = null, logger = null, canReportDelivery = null,
}) {
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new Error('dsh-ghost-hive: key reporting needs the intake store')
  if (typeof stateDir !== 'string' || stateDir === '') throw new Error('dsh-ghost-hive: key reporting needs stateDir')
  const filePath = path.join(stateDir, KEY_REPORT_FILE)
  let document = null
  let epoch = 0
  let disposed = false
  let inflight = null

  const svc = name => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])
  const registry = () => workspaceRegistry ?? svc('workspaceRegistry') ?? null

  function load() {
    if (document !== null) return
    if (fs.existsSync(filePath)) document = validateLedger(JSON.parse(fs.readFileSync(filePath, 'utf8')))
    else document = { version: 1, reports: {} }
  }
  function persist() {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(document, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, filePath)
  }
  function hiveActive() {
    return !lifecycle || typeof lifecycle.canAct !== 'function' || lifecycle.canAct() === true
  }
  function spaceActive(space) {
    return Boolean(space) && (space.lifecycle?.state ?? 'active') === 'active'
  }

  async function doScan({ spaceId = null } = {}) {
    // Hive 停用门禁：在任何加载/落盘/核对写之前直接返回，保证零写入。
    if (!hiveActive()) return { scanned: false, reason: 'lifecycle-inactive', delivered: [], retried: [], skipped: [] }
    load()
    const runEpoch = epoch
    const spaces = store.listSpaces({ includeArchived: true }).filter(s => spaceId === null || s.id === spaceId)
    const delivered = []
    const retried = []
    const skipped = []

    for (const space of spaces) {
      const liveSpace = () => store.getSpace(space.id)
      if (!spaceActive(liveSpace()) || !hiveActive()) continue

      // 崩溃窗口恢复：只对 sending 封条做只读原生 inbox 核对，不重发。
      let reconciled = false
      for (const row of Object.values(document.reports)) {
        if (row.spaceId !== space.id || row.status !== 'sending') continue
        if (!hiveActive() || !spaceActive(liveSpace())) break
        const exists = await nativeNoticeExists(row.sessionId, row.idempotencyKey, {
          prefix: KEY_REPORT_PREFIX, sourceKind: KEY_REPORT_SOURCE_KIND, idField: 'idempotencyKey', sessionController: svc('sessionController'),
        })
        if (!hiveActive() || !spaceActive(liveSpace())) break
        row.status = exists === true ? 'delivered' : 'unverified'
        if (row.status === 'delivered') row.deliveredAt = new Date().toISOString()
        row.error = exists === true ? null : 'seal found in sending state; native receipt not confirmed, never re-sent automatically'
        row.updatedAt = new Date().toISOString()
        reconciled = true
      }
      if (reconciled && hiveActive() && spaceActive(liveSpace())) persist()
      if (!hiveActive() || !spaceActive(liveSpace())) continue

      const candidates = await collectKeyReportCandidates({
        spaceId: space.id, store, intakeStore, exchange, jointSource, mainSettleStore, finalMergeStore, candidateStore,
        resolvePinned: typeof resolvePinned === 'function' ? resolvePinned : undefined,
      })
      const resolveManagerTarget = () => resolveSpaceManagerTarget({ spaceId: space.id, intakes: intakeStore.listTakeovers().filter(item => !item.standalone), store, workspaceRegistry: registry(), managerHandoverStore })
      const resolveTarget = candidate => candidate?.kind === 'joint-ready'
        ? resolveJointReadyTarget({ space: liveSpace(), candidate, intakes: intakeStore.listTakeovers(), workspaceRegistry: registry(), fallback: resolveManagerTarget })
        : resolveManagerTarget()

      for (const candidate of candidates) {
        if (disposed || runEpoch !== epoch || !hiveActive() || !spaceActive(liveSpace())) break
        const existing = document.reports[candidate.idempotencyKey]
        if (existing && ['delivered', 'unverified', 'sending'].includes(existing.status)) continue
        if (!validCandidate(candidate)) {
          skipped.push({ key: candidate?.idempotencyKey ?? null, reason: 'incomplete-candidate' })
          continue
        }
        const target = resolveTarget(candidate)
        if (!target.ok) {
          // 目标不可信时零写入（连本地行也不新增/修改），仅在返回值说明原因。
          skipped.push({ key: candidate.idempotencyKey, reason: target.reason })
          continue
        }
        const canInject = () => {
          if (disposed || runEpoch !== epoch || !hiveActive() || !spaceActive(liveSpace())) return false
          if (candidate.kind === 'delivery' && canReportDelivery && !canReportDelivery(candidate)) return false
          const current = resolveTarget(candidate)
          return current.ok && current.sessionId === target.sessionId && current.workspaceId === target.workspaceId
        }

        // 预检：先解析 live agent 并确认可注入、当前空闲，再落 sending 封条。
        // 若预检异步窗口内 Hive 停用/空间暂停/epoch 失效，直接返回且零写入（不建误封条、不碰原状态）。
        const agentsSvc = svc('agents')
        const sessionController = svc('sessionController')
        const liveAgent = await ensureLiveAgent(target.sessionId, { agents: agentsSvc, sessionController }).catch(() => null)
        if (!canInject()) continue

        const now = new Date().toISOString()
        const priorSnapshot = existing ? structuredClone(existing) : null
        const base = existing ?? {
          idempotencyKey: candidate.idempotencyKey,
          kind: candidate.kind,
          spaceId: space.id,
          spaceName: candidate.spaceName,
          repo: candidate.repo,
          shortRepo: candidate.shortRepo,
          number: candidate.number,
          ticket: candidate.ticket,
          url: candidate.url,
          title: candidate.title,
          evidence: candidate.evidence,
          envelope: formatKeyReportEnvelope(candidate),
          summary: formatKeyReportSummary(candidate),
          firstSeenAt: now,
          deliveredAt: null,
        }
        const row = {
          ...base,
          sessionId: target.sessionId,
          workspaceId: target.workspaceId,
          envelope: base.envelope ?? formatKeyReportEnvelope(candidate),
          summary: base.summary ?? formatKeyReportSummary(candidate),
          status: 'sending',
          sealedAt: now,
          error: null,
          updatedAt: now,
        }
        const preStatus = !liveAgent || typeof liveAgent.inject !== 'function'
          ? 'unavailable'
          : (typeof liveAgent.status === 'string' && liveAgent.status !== 'idle' ? 'pending' : null)
        if (preStatus !== null) {
          // 目标忙碌或暂不可注入：只记非 sending 状态供后续 tick 重试，绝不落误封条。
          document.reports[row.idempotencyKey] = { ...row, status: preStatus }
          persist()
          if (priorSnapshot) retried.push(row.idempotencyKey)
          continue
        }
        // 先落盘 sending 封条再投递（首送与重试一致）：进程崩溃也不会丢键重复通知。
        document.reports[row.idempotencyKey] = row
        persist()
        // 传入已预检的 liveAgent，避免 attemptNoticeDelivery 内部二次异步 resolveAgent 再次拉开停用窗口。
        const outcome = await attemptNoticeDelivery({
          sessionId: row.sessionId, envelope: row.envelope, summary: row.summary,
          agents: { get: id => id === row.sessionId ? liveAgent : agentsSvc?.get?.(id) },
          sessionController, sourceKind: KEY_REPORT_SOURCE_KIND, canInject,
        })
        if (disposed || runEpoch !== epoch) continue
        if (outcome.status === 'delivered') {
          // inject 已同步执行完成，如实记 delivered，绝不回滚成可重试状态。
          row.status = 'delivered'
          row.error = null
          row.deliveredAt = row.deliveredAt ?? new Date().toISOString()
          row.updatedAt = new Date().toISOString()
          persist()
          delivered.push(row.idempotencyKey)
          if (priorSnapshot) retried.push(row.idempotencyKey)
          continue
        }
        if (outcome.status === 'cancelled-disabled' || !canInject()) {
          // cancelled-disabled 保证未调用 inject：回滚误封条为投递前快照，不遗留 sending 到磁盘。
          if (priorSnapshot) document.reports[row.idempotencyKey] = priorSnapshot
          else delete document.reports[row.idempotencyKey]
          persist()
          continue
        }
        // pending / unavailable / unsupported：记录非 sending 状态供后续 tick 安静重试。
        row.status = outcome.status
        row.error = outcome.error ?? null
        row.updatedAt = new Date().toISOString()
        persist()
        if (priorSnapshot) retried.push(row.idempotencyKey)
      }
    }
    return { scanned: true, delivered, retried, skipped }
  }

  return {
    scan(options = {}) {
      if (disposed) return Promise.resolve({ scanned: false, reason: 'disposed', delivered: [], retried: [], skipped: [] })
      if (inflight) return inflight
      inflight = doScan(options).catch(error => {
        logger?.warn?.('dsh-ghost-hive key reporting scan failed: ' + (error?.message ?? error))
        throw error
      }).finally(() => { inflight = null })
      return inflight
    },
    list({ spaceId = null } = {}) {
      load()
      return structuredClone(Object.values(document.reports).filter(row => spaceId === null || row.spaceId === spaceId))
    },
    clearAll() {
      epoch += 1
      document = { version: 1, reports: {} }
      if (fs.existsSync(filePath)) persist()
    },
    dispose() {
      disposed = true
      epoch += 1
    },
  }
}
