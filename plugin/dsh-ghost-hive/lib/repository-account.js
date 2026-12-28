import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { inspectRepository, readDeclaredLogin, parseCredentialRoute } from './inspect.js'
import { repositoryKey } from './multi-repo.js'

const run = promisify(execFile)
const active = new Set()
const profileRoot = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'gh-profiles')
function profiles() {
  try {
    return fs.readdirSync(profileRoot(), { withFileTypes: true })
      .filter(d => d.isDirectory() && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(d.name)).map(d => d.name).sort()
  } catch { return [] }
}

function scriptPath() {
  const host = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-home-paths'))
  const resources = process.env.DSH_STATION_RESOURCES || path.resolve(path.dirname(host), '../../../..')
  const script = path.join(resources, 'workflow/skills/configure-gh-account/scripts/configure_local_git.py')
  if (!fs.existsSync(script)) throw new Error('找不到 Station 随包的 configure-gh-account 脚本，请核对安装。')
  return script
}

async function git(root, ...args) {
  try { return (await run('git', ['-C', root, ...args], { timeout: 8000 })).stdout.trim() }
  catch (err) { if (err.code === 1 && ['config', 'check-ignore'].includes(args[0])) return ''; throw new Error('读取 Git 配置失败，请检查工作区。') }
}

export async function accountPlan(facts, { checkAccess = false, signal } = {}) {
  const { gitRoot: root, account, remote } = facts
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/i.test(remote?.url ?? '')) return { fixed: false, problem: '仅支持 GitHub.com HTTPS 仓库' }
  const candidates = profiles()
  const declared = readDeclaredLogin(root)
  const hint = declared || account.configuredLogin || (candidates.length === 1 ? candidates[0] : null)
  const login = candidates.find(n => n.toLowerCase() === hint?.toLowerCase()) || ''
  const [name, email, helper, username, ignored, tracked, remoteHelper, remoteUser] = await Promise.all([
    ...['user.name', 'user.email', 'credential.https://github.com.helper', 'credential.https://github.com.username'].map(key => git(root, 'config', '--local', '--get', key)),
    git(root, 'check-ignore', '-v', '--', '.ghswitch'), git(root, 'ls-files', '--', '.ghswitch'),
    ...['helper', 'username'].map(key => git(root, 'config', '--local', '--get-urlmatch', 'credential.' + key, remote.url)),
  ])
  let problem = ''
  if (tracked) problem = '.ghswitch 已被跟踪，请先处理'
  else if (fs.existsSync(path.join(root, '.ghswitch')) && !declared) problem = '账号声明无效'
  else if (declared && account.configuredLogin && declared.toLowerCase() !== account.configuredLogin.toLowerCase()) problem = '声明和 Git 用户名冲突，请用 /configure-gh-account 核对'
  else if (!candidates.length || (declared && !login)) problem = '缺少独立账号目录，请先用 /configure-gh-account 初始化'
  const fixed = Boolean(!problem && login && declared === login && username === login && name && email &&
    remoteUser === login && remoteHelper === helper &&
    parseCredentialRoute(helper)?.ghConfigDir === fs.realpathSync(path.join(profileRoot(), login)) && /^\.gitignore:\d+:\/\.ghswitch\s/.test(ignored) &&
    account.status === 'verified' && account.login?.toLowerCase() === login.toLowerCase() && account.via === 'git-credential-helper')
  if (!problem && declared && account.status !== 'verified' && helper) problem = '已有账号登录未通过核验，请检查账号目录或重新登录。'
  if (fixed && checkAccess) {
    try { await verifyAccess(login, remote, signal) }
    catch (error) { signal?.throwIfAborted(); problem = error.message }
  }
  return { candidates, declared, login, name, email, fixed, problem, origin: remote.url }
}

async function verifyAccess(login, remote, signal) {
  const env = { ...process.env, GH_CONFIG_DIR: path.join(profileRoot(), login), GH_PROMPT_DISABLED: '1' }
  for (const key of ['GH_TOKEN','GITHUB_TOKEN','GH_DEBUG','GH_HOST','GH_ENTERPRISE_TOKEN','GITHUB_ENTERPRISE_TOKEN']) delete env[key]
  const query = async (endpoint, field) => {
    try { return (await run('gh', ['api', '--hostname', 'github.com', endpoint, '--jq', field], { env, signal, timeout: 12000 })).stdout.trim().toLowerCase() }
    catch { throw new Error(endpoint === 'user' ? '无法验证所选 GitHub 账号，请检查登录。' : '无法读取目标仓库，请检查访问权限。') }
  }
  if (await query('user', '.login') !== login.toLowerCase()) throw new Error('账号目录与实际登录不一致。')
  const repo = remote.owner + '/' + remote.repo
  if (await query('repos/' + repo, '.full_name') !== repo.toLowerCase()) throw new Error('目标仓库已变更，请重新核对。')
}

export async function pinAccount(facts, request, assertCurrent, signal) {
  const root = facts.gitRoot
  if (active.has(root)) throw new Error('该仓库正在配置账号。')
  active.add(root)
  try {
    const plan = await accountPlan(facts)
    const { login, name, email, origin, confirmed } = request ?? {}
    if (plan.problem) throw new Error(plan.problem)
    if (confirmed !== true || origin !== plan.origin || !plan.candidates.includes(login)) throw new Error('请重新核对仓库与所选账号。')
    if (plan.declared && plan.declared !== login) throw new Error('已有 .ghswitch 声明冲突，请在目标仓库用 /configure-gh-account 确认切换。')
    if (![name,email].every(v => typeof v === 'string' && v.trim() && v.length <= 254 && !/[\x00-\x1f<>]/.test(v)) || !/^\S+@\S+$/.test(email)) throw new Error('请确认有效的提交姓名和邮箱。')
    await verifyAccess(login, facts.remote, signal)
    for (const file of ['.ghswitch', '.gitignore']) {
      const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('拒绝覆盖非普通文件或链接。')
    }
    for (const flags of [[], ['--push']]) {
      if (await git(root, 'remote', 'get-url', ...flags, '--all', 'origin') !== origin) throw new Error('实际远端与核对地址不一致。')
    }
    assertCurrent()
    signal?.throwIfAborted()
    if (plan.fixed && plan.name === name && plan.email === email) return facts.account
    const script = scriptPath()
    try {
      await run('python3', ['-I', script, '--project', root, '--account', login, '--profile', path.join(profileRoot(), login),
        '--name=' + name.trim(), '--email=' + email.trim(), '--write-gitignore'], { timeout: 20000 })
    } catch { throw new Error('配置未完成。请检查声明、远端和 .gitignore，重新核对后再试。') }
    const fresh = await inspectRepository(root)
    const result = await accountPlan(fresh)
    if (repositoryKey(fresh) !== repositoryKey(facts) || !result.fixed || result.login !== login || result.name !== name.trim() || result.email !== email.trim()) throw new Error('本地配置已写入，但回读核验失败。请重新核对。')
    assertCurrent()
    return fresh.account
  } finally { active.delete(root) }
}
