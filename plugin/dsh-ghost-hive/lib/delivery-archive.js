import { deriveActionReceipt } from './work-record/index.js'
import { evaluateReceiptReadiness } from './work-record/delivery-readiness.js'

function failedArchive(derived, action, status, code, gap) {
  return { ready: false, status, action, reference: derived?.reference ?? null, receiptId: derived?.receiptId ?? null, recordKey: null, errorCode: code ?? null, gap }
}

/**
 * #216: annotate a host-verified success with its independent archive state.
 * A receipt write failure is surfaced, never thrown over the delivered fact and
 * never retried as another merge/release/deploy. If a verified receipt for the
 * exact same action+receiptId already exists, no write is attempted.
 */
export async function archiveActionResult({ action, result, writer, workStore = null }) {
  const derived = deriveActionReceipt(action, result)
  if (!derived) return { result, archive: { ready: false, status: 'not-applicable', action, reference: null, receiptId: null, gap: '没有已核实的成功事实，不生成完成回执。' } }
  let hadPending = false
  if (workStore && typeof workStore.list === 'function') {
    const spaceId = result?.record?.spaceId ?? result?.spaceId ?? null
    const existing = evaluateReceiptReadiness({ workStore, receipts: [{ reference: derived.reference, action: derived.action, receiptId: derived.receiptId }], spaceId })
    hadPending = !existing.ready && existing.receipts.some(item => item.state !== 'missing')
    if (existing.ready) {
      const found = existing.receipts[0]
      return { result: { ...result, archivePending: false, complete: true }, archive: { ready: true, status: 'verified', alreadyArchived: true, recovered: false, action, reference: derived.reference, receiptId: derived.receiptId, recordKey: found.recordKey ?? null, url: found.url ?? null, gap: null } }
    }
  }
  if (typeof writer !== 'function') {
    const archive = failedArchive(derived, action, 'failed', 'ARCHIVE_WRITER_UNAVAILABLE', '回执写入入口不可用，真实成功结果保留，待补写。')
    return { result: { ...result, archivePending: true, complete: false }, archive }
  }
  let recorded = null
  let error = null
  try { recorded = await writer(derived) } catch (caught) { error = caught }
  if (error) {
    const code = String(error?.code ?? 'ARCHIVE_WRITE_FAILED')
    const archive = failedArchive(derived, action, 'failed', code, '回执写入失败（' + code + '），真实成功结果保留，待补写或核实；不重放已成功的动作。')
    return { result: { ...result, archivePending: true, complete: false }, archive }
  }
  const saved = recorded?.record && typeof recorded.record === 'object' ? recorded.record : recorded
  const status = typeof recorded?.status === 'string' ? recorded.status : typeof saved?.status === 'string' ? saved.status : 'failed'
  const verified = status === 'verified' && saved?.source?.hostAction?.success === true
  const gapMessage = recorded?.gap?.message ?? saved?.gap?.message ?? null
  const archive = verified
    ? { ready: true, status: 'verified', alreadyArchived: false, recovered: hadPending, action, reference: derived.reference, receiptId: derived.receiptId, recordKey: saved?.workKey ?? recorded?.workKey ?? null, url: saved?.url ?? recorded?.url ?? null, gap: null }
    : { ready: false, status, action, reference: derived.reference, receiptId: derived.receiptId, recordKey: saved?.workKey ?? recorded?.workKey ?? null, gap: gapMessage ?? (status === 'failed' ? '回执写入未返回可核实的记录，待补写。' : '回执尚未读回核实（状态 ' + status + '），待补写或核实。') }
  return { result: verified ? { ...result, archivePending: false, complete: true } : { ...result, archivePending: true, complete: false }, archive }
}
