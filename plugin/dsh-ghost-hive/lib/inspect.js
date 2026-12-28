import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const GH_USER_ARGS = host => ['api', '--hostname', host, 'user', '--jq', '.login']

export class InspectionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'InspectionError'
    this.code = code
  }
}

/** Remove userinfo, query and fragment from a remote URL before persisting or rendering. */
export function sanitizeRemoteUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  const trimmed = raw.trim()
  try {
    const url = new URL(trimmed)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return trimmed
  }
}

export function parseRemoteUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const cleaned = sanitizeRemoteUrl(raw)
  try {
    const url = new URL(cleaned)
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null
    const segments = url.pathname.split('/').filter(Boolean)
    if (segments.length < 2) return { host: url.hostname.toLowerCase(), owner: null, repo: null }
    const owner = segments.at(-2)
    const repo = segments.at(-1).replace(/\.git$/, '')
    return { host: url.hostname.toLowerCase(), owner, repo: repo || null }
  } catch {
    const scp = /^(?:[^@/]+@)?([^:/\s]+):([^/\s]+)\/(.+)$/.exec(cleaned)
    if (!scp) return null
    return { host: scp[1].toLowerCase(), owner: scp[2], repo: scp[3].replace(/\.git$/, '') || null }
  }
}

async function gitText(exec, repoPath, args, trim = true) {
  try {
    const result = await exec('git', ['-C', repoPath, ...args], { timeout: 10_000, maxBuffer: 256 * 1024 })
    if (result?.code) return { ok: false, stdout: '', code: result.code }
    const stdout = String(result.stdout ?? '')
    return { ok: true, stdout: trim ? stdout.trim() : stdout, code: 0 }
  } catch (error) {
    return { ok: false, stdout: '', code: typeof error.code === 'number' ? error.code : null }
  }
}

export function readDeclaredLogin(gitRoot) {
  try {
    const file = path.join(gitRoot, '.ghswitch')
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 4096) return null
    const line = fs.readFileSync(file, 'utf8').trim()
    return GITHUB_LOGIN_RE.test(line) ? line : null
  } catch {
    return null
  }
}

const HELPER_REMEDY = '请在仓库根的 .ghswitch 填写唯一的 GitHub 登录名，或使用 configure-gh-account 为该仓库配置独立 GH_CONFIG_DIR，并核对 gh auth login。'

export function parseCredentialRoute(helper) {
  if (/[;&|><`$(){}'"\\\n\r]/.test(helper) || !helper.startsWith('!')) return null
  const tokens = helper.slice(1).split(/\s+/)
  const ghBinary = tokens.at(-3)
  if (tokens.at(-2) !== 'auth' || tokens.at(-1) !== 'git-credential'
    || !(ghBinary === 'gh' || (path.isAbsolute(ghBinary) && /^[A-Za-z0-9_./+-]+$/.test(ghBinary) && path.basename(ghBinary) === 'gh'))) return null
  if (tokens.length === 3) return { ghConfigDir: null }
  if (tokens[0] !== 'env') return null
  let index = 1
  while (tokens[index] === '-u' && /^[A-Z0-9_]+$/.test(tokens[index + 1] ?? '')) index += 2
  let ghConfigDir = null
  for (; index < tokens.length - 3; index++) {
    const match = /^([A-Z0-9_]+)=([A-Za-z0-9_./:=+,-]+)$/.exec(tokens[index])
    if (!match) return null
    if (match[1] === 'GH_CONFIG_DIR') ghConfigDir = match[2]
  }
  return ghConfigDir && path.isAbsolute(ghConfigDir) ? { ghConfigDir } : null
}

function credentialUrl(host, originUrl) {
  const sanitized = sanitizeRemoteUrl(originUrl)
  const remote = parseRemoteUrl(sanitized)
  if (remote?.host !== host) return `https://${host}`
  if (/^https:\/\//i.test(sanitized)) return sanitized
  return remote.owner && remote.repo ? `https://${host}/${remote.owner}/${remote.repo}.git` : `https://${host}`
}

async function readConfiguredLogin(exec, repoPath, host, originUrl) {
  if (host) {
    const result = await gitText(exec, repoPath, ['config', '--get-urlmatch', 'credential.username', credentialUrl(host, originUrl)])
    if (result.ok && GITHUB_LOGIN_RE.test(result.stdout)) return result.stdout
  }
  const result = await gitText(exec, repoPath, ['config', '--get', 'github.user'])
  return result.ok && GITHUB_LOGIN_RE.test(result.stdout) ? result.stdout : null
}

/** The stock helper uses gh storage; pin a verified account without switching gh globally. */
async function pinStandardGhAccount({ exec, ghPath, host, env, login }) {
  const options = { env, timeout: 8_000, maxBuffer: 16 * 1024 }
  try {
    if (!login) {
      const status = await exec(ghPath, [
        'auth', 'status', '--hostname', host, '--no-refresh', '--json', 'hosts',
        '--jq', '.hosts["github.com"] // [] | map(.login)',
      ], options)
      const logins = JSON.parse(status.stdout)
      if (status.code || !Array.isArray(logins) || logins.length !== 1 || !GITHUB_LOGIN_RE.test(logins[0])) return null
      login = logins[0]
    }
    const result = await exec(ghPath, ['auth', 'token', '--hostname', host, '--user', login, '--no-refresh'], options)
    const token = String(result.stdout ?? '').trim()
    if (result.code || !token || /\s/.test(token)) return null
    const pinnedEnv = { ...env, GH_TOKEN: token }
    const viewer = await exec(ghPath, GH_USER_ARGS(host), { ...options, env: pinnedEnv })
    const verifiedLogin = String(viewer.stdout ?? '').trim()
    if (viewer.code || verifiedLogin.toLowerCase() !== login.toLowerCase()) return null
    return { env: pinnedEnv, login: verifiedLogin }
  } catch {
    return null
  }
}

async function readCredentialHelpers(exec, repoPath, url) {
  const helpers = []
  const matches = new Map()
  const result = await gitText(exec, repoPath, ['config', '--null', '--get-regexp', '^credential([.].+)?[.]helper$'], false)
  for (const entry of result.stdout.split('\0').filter(Boolean)) {
    const separator = entry.indexOf('\n')
    if (separator < 0) continue
    const key = entry.slice(0, separator)
    if (key !== 'credential.helper') {
      if (!matches.has(key)) {
        const probe = key.replace(/[.]helper$/, '.hiveroutematch')
        const match = await gitText(exec, repoPath, ['-c', `${probe}=1`, 'config', '--get-urlmatch', 'credential.hiveroutematch', url])
        matches.set(key, match.ok && match.stdout === '1')
      }
      if (!matches.get(key)) continue
    }
    const helper = entry.slice(separator + 1)
    if (helper) helpers.push(helper.trim())
    else helpers.length = 0
  }
  return helpers
}

/** Reuse the configured route while keeping repository helper commands out of the shell. */
export async function resolveGitHubCommandEnv({ exec, repoPath, host = 'github.com', originUrl = null, env = process.env, ghPath = 'gh' }) {
  if (originUrl === null && repoPath) {
    const origin = await gitText(exec, repoPath, ['config', '--get', 'remote.origin.url'])
    originUrl = origin.ok ? origin.stdout : null
  }
  const helpers = await readCredentialHelpers(exec, repoPath, credentialUrl(host, originUrl))

  const cleanEnv = {}
  for (const [key, value] of Object.entries(env ?? process.env)) {
    if (['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_DEBUG', 'GH_CONFIG_DIR'].includes(key)) continue
    if (typeof value === 'string') cleanEnv[key] = value
  }
  cleanEnv.GH_PROMPT_DISABLED = '1'
  const helperConfigured = helpers.length > 0
  const routes = [...new Set(helpers)].map(parseCredentialRoute)
  const route = routes.length === 1 ? routes[0] : null
  if (!route) return { env: cleanEnv, route, helperConfigured, reason: helperConfigured ? HELPER_REMEDY : null }
  if (route.ghConfigDir) {
    cleanEnv.GH_CONFIG_DIR = route.ghConfigDir
    return { env: cleanEnv, route, helperConfigured }
  }

  const declaredLogin = readDeclaredLogin(repoPath)
  const configuredLogin = await readConfiguredLogin(exec, repoPath, host, originUrl)
  if (declaredLogin && configuredLogin && declaredLogin.toLowerCase() !== configuredLogin.toLowerCase()) {
    return { env: cleanEnv, route: null, helperConfigured, reason: '仓库的 .ghswitch 与 GitHub 用户名配置不一致。' + HELPER_REMEDY }
  }
  const pinned = host === 'github.com' ? await pinStandardGhAccount({ exec, ghPath, host, env: cleanEnv, login: declaredLogin ?? configuredLogin }) : null
  if (!pinned) {
    return { env: cleanEnv, route: null, helperConfigured, reason: '标准 gh 凭据助手未能核对唯一的 GitHub 登录账号。' + HELPER_REMEDY }
  }
  return { ...pinned, route, helperConfigured }
}

async function verifyAccount({ exec, repoPath, host, originUrl, env, ghPath, now }) {
  const configuredLogin = await readConfiguredLogin(exec, repoPath, host, originUrl) ?? readDeclaredLogin(repoPath)

  const checkedAt = now()
  if (!host) {
    return {
      status: configuredLogin ? 'unverified' : 'unknown',
      host: null,
      login: null,
      configuredLogin,
      via: 'none',
      reason: configuredLogin ? '未配置 GitHub 远端，无法通过只读认证入口核对账号。' : '未配置远端，也没有可核实的 GitHub 认证证据。',
      checkedAt,
    }
  }
  if (host !== 'github.com') {
    return {
      status: configuredLogin ? 'unverified' : 'unknown',
      host,
      login: null,
      configuredLogin,
      via: 'none',
      reason: '首版仅实时核对 github.com，未对该远端发起认证请求。',
      checkedAt,
    }
  }

  const { env: cleanEnv, route, helperConfigured, reason: routeReason, login: verifiedLogin } = await resolveGitHubCommandEnv({ exec, repoPath, host, originUrl, env, ghPath })

  let login = verifiedLogin ?? null
  let failed = false
  if (!login && (!helperConfigured || route)) {
    try {
      const response = await exec(ghPath, GH_USER_ARGS('github.com'), {
        env: cleanEnv,
        timeout: 8_000,
        maxBuffer: 16 * 1024,
      })
      const candidate = String(response.stdout ?? '').trim()
      if (GITHUB_LOGIN_RE.test(candidate)) login = candidate
    } catch {
      failed = true
    }
  }

  const matchesConfiguredLogin = configuredLogin === null || login === null ? null : login.toLowerCase() === configuredLogin.toLowerCase()
  let status = 'unknown'
  let reason
  if (login) {
    status = 'verified'
    reason = matchesConfiguredLogin === false
      ? '只读 gh api user 返回的登录名与仓库配置值不一致，已按实际认证结果记录。'
      : '已通过只读 gh api user 实时核对。'
  } else if (configuredLogin) {
    status = 'unverified'
    reason = routeReason ?? (failed ? '只读认证入口不可用，配置值未验证（未实时核实）。' : '只读认证入口未确认该账号，配置值未验证（未实时核实）。')
  } else {
    reason = routeReason ?? (failed ? '只读认证入口不可用，账号未知。' : '没有只读认证证据，账号未知。')
  }

  return {
    status,
    host,
    login,
    configuredLogin,
    via: route ? 'git-credential-helper' : 'default-gh',
    reason,
    checkedAt,
  }
}

export async function validateDevBranch(repoPath, branchName, { exec = execFileAsync } = {}) {
  const name = typeof branchName === 'string' ? branchName.trim() : ''
  if (!name || name.startsWith('-')) throw new InspectionError('INVALID_BRANCH_NAME', '开发分支名称不能为空或以连字符开头。')

  if (name.startsWith('refs/remotes/')) {
    const format = await gitText(exec, repoPath, ['check-ref-format', name])
    if (!format.ok) throw new InspectionError('INVALID_BRANCH_NAME', `无效的开发分支名称：${name}`)
    const tracking = await gitText(exec, repoPath, ['rev-parse', '--verify', '--quiet', name])
    if (tracking.ok) {
      const rest = name.slice('refs/remotes/'.length)
      const slash = rest.indexOf('/')
      if (slash > 0 && slash < rest.length - 1) return { name: rest, source: 'remote', ref: name, remote: rest.slice(0, slash) }
    }
    throw new InspectionError('DEV_BRANCH_NOT_FOUND', `已有远端跟踪分支中不存在「${name}」。`)
  }

  const format = await gitText(exec, repoPath, ['check-ref-format', '--branch', name])
  if (!format.ok) throw new InspectionError('INVALID_BRANCH_NAME', `无效的开发分支名称：${name}`)

  const localRef = `refs/heads/${name}`
  const local = await gitText(exec, repoPath, ['rev-parse', '--verify', '--quiet', localRef])
  if (local.ok) {
    return { name, source: 'local', ref: localRef, remote: null }
  }

  const slash = name.indexOf('/')
  if (slash > 0 && slash < name.length - 1) {
    const remote = name.slice(0, slash)
    const explicitRef = `refs/remotes/${name}`
    const explicit = await gitText(exec, repoPath, ['rev-parse', '--verify', '--quiet', explicitRef])
    if (explicit.ok) return { name, source: 'remote', ref: explicitRef, remote }
  }

  const originRef = `refs/remotes/origin/${name}`
  const origin = await gitText(exec, repoPath, ['rev-parse', '--verify', '--quiet', originRef])
  if (origin.ok) {
    return { name, source: 'remote', ref: originRef, remote: 'origin' }
  }
  const otherRemotes = await gitText(exec, repoPath, ['for-each-ref', '--format=%(refname)', 'refs/remotes'])
  if (otherRemotes.ok) {
    const match = otherRemotes.stdout.split('\n').find(ref => ref.startsWith('refs/remotes/') && ref.endsWith(`/${name}`) && ref.length > 'refs/remotes/'.length + name.length + 1)
    if (match) {
      const remote = match.slice('refs/remotes/'.length, -(name.length + 1))
      const commit = await gitText(exec, repoPath, ['rev-parse', '--verify', '--quiet', match])
      if (commit.ok) return { name, source: 'remote', ref: match, remote }
    }
  }
  throw new InspectionError('DEV_BRANCH_NOT_FOUND', `本地和已有远端跟踪分支中都不存在开发分支「${name}」。`)
}

export function assertWorkspaceRoot(workspace, gitFacts) {
  if (gitFacts.gitRoot !== fs.realpathSync(workspace.path)) {
    throw new Error(`工作区必须位于 Git 仓库根目录：${gitFacts.gitRoot}`)
  }
}

export async function inspectRepository(repoPath, { exec = execFileAsync, env = process.env, ghPath = 'gh' } = {}) {
  const top = await gitText(exec, repoPath, ['rev-parse', '--show-toplevel'])
  if (!top.ok || !top.stdout) throw new InspectionError('NOT_A_GIT_REPOSITORY', `工作区不是 Git 仓库：${repoPath}`)
  const gitRoot = fs.realpathSync(top.stdout)
  const [current, rawRemote, headCommit] = await Promise.all([
    gitText(exec, repoPath, ['branch', '--show-current']),
    gitText(exec, repoPath, ['config', '--get', 'remote.origin.url']),
    gitText(exec, repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']),
  ])
  // An unborn repository has a symbolic HEAD branch but no commit object at all.
  // Report it explicitly so binding never invents a development branch.
  const empty = !(headCommit.ok && Boolean(headCommit.stdout))
  const sanitized = rawRemote.ok ? sanitizeRemoteUrl(rawRemote.stdout) : ''
  const parsed = sanitized ? parseRemoteUrl(sanitized) : null
  const remote = sanitized ? { name: 'origin', url: sanitized, ...(parsed ?? { host: null, owner: null, repo: null }) } : null
  const repoName = remote?.repo ?? path.basename(gitRoot)
  const account = await verifyAccount({ exec, repoPath: gitRoot, host: remote?.host ?? null, originUrl: sanitized, env, ghPath, now: () => new Date().toISOString() })
  return {
    gitRoot,
    currentBranch: !empty && current.ok && current.stdout ? current.stdout : null,
    remote,
    repoName,
    account,
    empty,
  }
}
