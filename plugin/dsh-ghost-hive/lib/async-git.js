import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const git = (cwd, args) => run('git', args, { cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024 })

export async function readHead(worktreePath) {
  if (!worktreePath) return null
  try {
    const { stdout } = await git(worktreePath, ['rev-parse', 'HEAD'])
    return stdout.trim() || null
  } catch { return null }
}

export async function readCommitProgress({ worktreePath, from, to }) {
  if (!from || !to) return 'unknown'
  if (from === to) return 'same'
  if (!worktreePath) return 'unknown'
  try {
    await git(worktreePath, ['merge-base', '--is-ancestor', from, to])
    return 'advanced'
  } catch (error) {
    return error.code === 1 ? 'diverged' : 'unknown'
  }
}
