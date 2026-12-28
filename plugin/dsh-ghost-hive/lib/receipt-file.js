import fs from 'node:fs'
import path from 'node:path'

// Calls from an unloaded plugin can finish after a new instance reconciled the
// same ledger. Keep the check and rename synchronous within the DSH process.
export function openReceiptFile(filePath, initial, StoreError) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let snapshot = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined
  if (snapshot === undefined) persist(initial)
  return { document: JSON.parse(snapshot), persist }

  function persist(next) {
    if (snapshot !== undefined && fs.readFileSync(filePath, 'utf8') !== snapshot) {
      throw new StoreError('STALE_RECEIPT_STORE', '登记已由其他实例更新，拒绝覆盖最新回执。')
    }
    const temp = `${filePath}.${process.pid}.tmp`
    const serialized = JSON.stringify(next, null, 2) + '\n'
    fs.writeFileSync(temp, serialized, { mode: 0o600 })
    fs.renameSync(temp, filePath)
    snapshot = serialized
  }
}
