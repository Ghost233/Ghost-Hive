import { watch } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

// Watches are hints only. Never authorize dispatch from a filesystem event.
// Watch parent directories because Git replaces refs by renaming a lockfile.
export function createGitEvents(onChange) {
  const entries = new Map()
  let disposed = false
  function forget(key) {
    const entry = entries.get(key)
    if (!entry) return
    entries.delete(key)
    clearTimeout(entry.timer)
    for (const watcher of entry.watchers) watcher.close()
  }
  async function track(record) {
    const { issueKey, worktreePath, branch } = record
    if (disposed || !issueKey) return
    if (!worktreePath || record.seats?.at(-1)?.status !== 'released' || ['failed', 'cancelled'].includes(record.status)) return forget(issueKey)
    const old = entries.get(issueKey)
    if (old && old.worktreePath === worktreePath && old.branch === branch) return
    forget(issueKey)
    const entry = { worktreePath, branch, watchers: [], timer: null }
    entries.set(issueKey, entry)
    const current = () => entries.get(issueKey) === entry
    const changed = () => {
      if (!current()) return
      clearTimeout(entry.timer)
      entry.timer = setTimeout(() => { if (current()) onChange(record) }, 120)
      entry.timer.unref?.()
    }
    function listen(directory, names) {
      if (!current()) return
      const watcher = watch(directory, { persistent: false }, (_, name) => {
        if (!name || names.includes(name)) changed()
      })
      watcher.on('error', () => watcher.close())
      entry.watchers.push(watcher)
    }
    try {
      const dot = path.join(worktreePath, '.git')
      let admin = dot, common = dot
      if (!(await stat(dot)).isDirectory()) {
        const pointer = (await readFile(dot, 'utf8')).trim()
        if (!pointer.startsWith('gitdir: ')) return forgetIfCurrent()
        admin = path.resolve(worktreePath, pointer.slice(8))
        const relative = await readFile(path.join(admin, 'commondir'), 'utf8').catch(() => '.')
        common = path.resolve(admin, relative.trim())
      }
      listen(admin, ['HEAD', 'commondir'])
      listen(common, ['config', 'packed-refs'])
      if (branch && !branch.split('/').some(part => !part || part === '..' || part === '.')) {
        const ref = path.join(common, 'refs', 'heads', branch)
        // Packed branches can lack a loose ref directory. Keep the other watchers
        // alive and observe this worktree's HEAD log across the first loose commit.
        try { listen(path.join(admin, 'logs'), ['HEAD']) } catch { /* reflogs may be disabled */ }
        try { listen(path.dirname(ref), [path.basename(ref)]) } catch { /* packed ref */ }
      }
    } catch {
      // Missing worktrees or unsupported filesystems rely on reconciliation.
      forgetIfCurrent()
    }
    function forgetIfCurrent() { if (current()) forget(issueKey) }
  }
  function clear() { for (const key of entries.keys()) forget(key) }
  return { track, forget, clear, dispose() { disposed = true; clear() } }
}
