import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)

// #174: deterministic, local-only version observation. This never calls a model
// and never writes the repository; it only reads Git HEAD for the registered path.
export const DEFAULT_REPO_CHECK_INTERVAL_MINUTES = 24 * 60

function failureReason(error) {
  const stderr = typeof error?.stderr === 'string'
    ? error.stderr
    : Buffer.isBuffer(error?.stderr) ? error.stderr.toString('utf8') : ''
  const detail = stderr.trim().split(/\r?\n/).filter(Boolean).pop()
  const message = detail || String(error?.message ?? error ?? '').trim()
  return ('无法读取仓库 Git 版本' + (message ? '：' + message : '')).slice(0, 240)
}

export async function readRepoVersion(workspacePath) {
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '') {
    return { ok: false, reason: '仓库工作区路径缺失，无法读取 Git 版本。' }
  }
  const run = async args => (await exec('git', ['--no-optional-locks', '-C', workspacePath, ...args], {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  })).stdout.trim()
  try {
    const commit = await run(['rev-parse', '--verify', 'HEAD^{commit}'])
    if (!/^[0-9a-f]{40,64}$/.test(commit)) return { ok: false, reason: 'Git HEAD 不是有效的提交标识。' }
    let branch = null
    try { branch = await run(['rev-parse', '--abbrev-ref', 'HEAD']) || null } catch { branch = null }
    return { ok: true, commit, branch }
  } catch (error) {
    return { ok: false, reason: failureReason(error) }
  }
}
