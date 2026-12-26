import fs from 'node:fs'
import path from 'node:path'

/** Refuse to reuse or delete an occupied output directory; only create a new/empty one. */
export function ensureEmptyOutputDirectory(target) {
  if (typeof target !== 'string' || target.trim() === '') throw new Error('output directory path is required')
  const resolved = path.resolve(target)
  let stat = null
  try { stat = fs.lstatSync(resolved) } catch (error) { if (error?.code !== 'ENOENT') throw error }
  if (stat === null) { fs.mkdirSync(resolved, { recursive: true }); return resolved }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('output path is not a plain directory (非空目录检查失败): ' + resolved)
  const entries = fs.readdirSync(resolved)
  if (entries.length > 0) throw new Error('output directory is non-empty (非空): ' + resolved + '; refusing to delete existing files. Use a new --out path.')
  return resolved
}
