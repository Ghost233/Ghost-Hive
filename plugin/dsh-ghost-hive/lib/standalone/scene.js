import fs from 'node:fs'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { sanitizeRemoteUrl, parseRemoteUrl } from '../inspect.js'
import { repositoryKey } from '../multi-repo.js'
import { workspaceDirectory } from '../workspace.js'
import { spaceLifecycleOf } from '../store.js'
import { StandaloneError, isBusinessRepo, standaloneRepoOf, validateStandaloneMetadata } from './model.js'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 8000

function fail(code, message) {
  throw new StandaloneError(code, message)
}

function comparable(value) {
  try { return fs.realpathSync(value) } catch { return path.resolve(value) }
}

/** Static standalone ownership/scene binding shared by recovery, resume and query. */
export function resolveStandaloneBinding(space, intake, workspaceRegistry = null) {
  if (!intake?.standalone) fail('STANDALONE_BINDING_INVALID', '工单没有独立单归属元数据。')
  try { validateStandaloneMetadata(intake.standalone, { repoKey: intake.repoKey }) } catch (error) {
    fail('STANDALONE_BINDING_INVALID', '独立单归属元数据无效：' + String(error?.message ?? error))
  }
  if (!space) fail('STANDALONE_SPACE_NOT_FOUND', '独立单所属空间不存在或已解绑。')
  const lifecycle = spaceLifecycleOf(space)
  if (lifecycle !== 'active') fail('STANDALONE_SPACE_NOT_ACTIVE', '空间当前为 ' + lifecycle + '，不恢复或续做独立单；保留原登记等待空间恢复 active。')
  const repo = standaloneRepoOf(space, intake)
  if (!repo || !isBusinessRepo(space, repo)) fail('STANDALONE_REPO_NOT_BUSINESS', '独立单目标仓已不是该多仓协作空间绑定的业务仓；不借用协调仓或空间主管身份。')
  const meta = intake.standalone
  const key = repositoryKey(repo)
  if (String(key).toLowerCase() !== String(intake.repoKey).toLowerCase() || String(meta.repoKey).toLowerCase() !== String(intake.repoKey).toLowerCase()) {
    fail('STANDALONE_REPO_MISMATCH', '独立单登记仓库 ' + intake.repoKey + ' 与业务仓绑定 ' + key + ' 不一致。')
  }
  if (meta.workspaceId !== repo.workspaceId) fail('STANDALONE_WORKSPACE_MISMATCH', '独立单登记的业务仓工作区与当前绑定不一致，原现场未确认。')
  if (!repo.owner || repo.owner.id !== meta.ownerId) fail('STANDALONE_OWNER_CHANGED', '业务仓负责人身份已变化，不再沿用原独立单授权。')
  if (meta.ownerSessionId && repo.owner.sessionId !== meta.ownerSessionId) fail('STANDALONE_OWNER_CHANGED', '业务仓负责人会话绑定已变化，原独立单负责人身份无法继续确认。')
  if (typeof repo.workspacePath !== 'string' || repo.workspacePath.trim() === '' || !path.isAbsolute(repo.workspacePath)) {
    fail('STANDALONE_WORKSPACE_MISMATCH', '业务仓绑定缺少绝对工作区路径，无法重核独立单现场。')
  }
  if (workspaceRegistry && typeof workspaceRegistry.get === 'function') {
    const workspace = workspaceRegistry.get(repo.workspaceId)
    if (!workspace) fail('STANDALONE_WORKSPACE_MISMATCH', '业务仓绑定的原生工作区已不存在，原现场未确认。')
    const directory = workspaceDirectory(workspaceRegistry, workspace)
    if (!directory || comparable(directory) !== comparable(repo.workspacePath)) {
      fail('STANDALONE_WORKSPACE_MISMATCH', '业务仓原生工作区目录与绑定路径不一致，原现场未确认。')
    }
  }
  const remote = repo.remote
  if (!remote?.host || !remote?.owner || !remote?.repo) fail('STANDALONE_REMOTE_UNREADABLE', '业务仓缺少可核对的绑定远端。')
  return { space, meta, repo, remoteName: remote.name ?? 'origin' }
}

function matchesBoundRemote(actual, bound) {
  return Boolean(actual && bound?.host && bound?.owner && bound?.repo
    && actual.host?.toLowerCase() === String(bound.host).toLowerCase()
    && actual.owner?.toLowerCase() === String(bound.owner).toLowerCase()
    && actual.repo?.toLowerCase() === String(bound.repo).toLowerCase())
}

function assertBoundRemoteUrls(raw, repo, label) {
  const urls = String(raw ?? '').split(/\r?\n/).map(sanitizeRemoteUrl).filter(Boolean)
  if (urls.length === 0) fail('STANDALONE_REMOTE_UNREADABLE', '业务仓 Git 远端 ' + label + ' 没有可核对的地址。')
  const mismatch = urls.find(url => !matchesBoundRemote(parseRemoteUrl(url), repo.remote))
  if (mismatch !== undefined || urls.some(url => !parseRemoteUrl(url))) {
    const bound = repo.remote
    fail('STANDALONE_REMOTE_MISMATCH', '业务仓 Git 远端 ' + label + '（' + (mismatch ?? '无法解析') + '）与绑定远端 ' + bound.host + '/' + bound.owner + '/' + bound.repo + ' 不一致；未恢复、未续做、未修改登记。')
  }
}

function assertGitOk(result, code, message) {
  if (!result.ok) fail(code, message)
  return result.stdout
}

function worktreePathOf(execution) {
  return typeof execution?.worktreePath === 'string' && execution.worktreePath.trim() !== '' ? execution.worktreePath : null
}

function assertExecutionMatchesIntake(execution, space, intake) {
  if (!execution) return
  if (execution.spaceId !== space.id || execution.repoKey !== intake.repoKey || execution.number !== intake.number) {
    fail('STANDALONE_BINDING_INVALID', '执行登记与独立单业务仓 / 空间身份不一致，拒绝沿用原现场。')
  }
}

async function gitAsync(exec, cwd, args, env) {
  try {
    const result = await exec('git', ['-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: '0' } })
    if (result?.code !== undefined && result.code !== 0) return { ok: false, stdout: '' }
    return { ok: true, stdout: String(result?.stdout ?? '').trim() }
  } catch { return { ok: false, stdout: '' } }
}

async function inspectGitSceneAsync({ exec, env, repoPath, remoteName, repo, repoCommonDir, worktreePath }) {
  let repoStat = null
  try { repoStat = fs.statSync(repoPath) } catch { repoStat = null }
  if (!repoStat?.isDirectory()) fail('STANDALONE_WORKSPACE_UNREADABLE', '业务仓工作区目录不存在或不可读：' + repoPath)
  const top = assertGitOk(await gitAsync(exec, repoPath, ['rev-parse', '--show-toplevel'], env), 'STANDALONE_WORKSPACE_UNREADABLE', '业务仓工作区不是可读的 Git 仓库：' + repoPath)
  if (comparable(top) !== comparable(repoPath)) fail('STANDALONE_WORKSPACE_MISMATCH', '业务仓工作区不是 Git 仓库根目录，原现场未确认：' + repoPath)
  const remoteRaw = assertGitOk(await gitAsync(exec, repoPath, ['remote', 'get-url', '--all', remoteName], env), 'STANDALONE_REMOTE_UNREADABLE', '无法读取业务仓远端 ' + remoteName + ' 的有效地址；原现场未确认。')
  assertBoundRemoteUrls(remoteRaw, repo, remoteName)
  const commonRel = assertGitOk(await gitAsync(exec, repoPath, ['rev-parse', '--git-common-dir'], env), 'STANDALONE_WORKSPACE_UNREADABLE', '无法读取业务仓 Git 公共目录。')
  const common = comparable(path.resolve(comparable(repoPath), commonRel))
  if (repoCommonDir && common !== repoCommonDir) fail('STANDALONE_WORKSPACE_MISMATCH', '业务仓 Git 公共目录已变化，原现场未确认。')
  if (!worktreePath) return { repoPath: comparable(repoPath), repoCommonDir: common, worktree: null }
  let wtStat = null
  try { wtStat = fs.statSync(worktreePath) } catch { wtStat = null }
  if (!wtStat?.isDirectory()) fail('STANDALONE_WORKTREE_UNREADABLE', '独立单登记工作树不可读或缺失，原现场未确认。')
  const wt = comparable(worktreePath)
  if (wt === comparable(repoPath)) fail('STANDALONE_WORKTREE_MISMATCH', '独立单执行现场指向业务仓主检出而非独立工作树，拒绝恢复或续做。')
  const wtTopRes = await gitAsync(exec, wt, ['rev-parse', '--show-toplevel'], env)
  if (!wtTopRes.ok) fail('STANDALONE_WORKTREE_UNREADABLE', '独立单工作树 Git 现场不可读，保留待核实。')
  if (comparable(wtTopRes.stdout) !== wt) fail('STANDALONE_WORKTREE_MISMATCH', '独立单工作树根目录与登记路径不一致，原现场未确认。')
  const wtCommonRel = assertGitOk(await gitAsync(exec, wt, ['rev-parse', '--git-common-dir'], env), 'STANDALONE_WORKTREE_UNREADABLE', '无法读取独立单工作树 Git 公共目录。')
  const wtCommon = comparable(path.resolve(wt, wtCommonRel))
  if (wtCommon !== common) fail('STANDALONE_WORKTREE_MISMATCH', '独立单工作树不属于该业务仓 Git 仓库（可能指向协调仓或其他仓库），拒绝恢复或续做。')
  const wtRemoteRaw = assertGitOk(await gitAsync(exec, wt, ['remote', 'get-url', '--all', remoteName], env), 'STANDALONE_REMOTE_UNREADABLE', '无法读取独立单工作树远端 ' + remoteName + ' 的有效地址。')
  assertBoundRemoteUrls(wtRemoteRaw, repo, remoteName)
  return { repoPath: comparable(repoPath), repoCommonDir: common, worktree: { path: wt, exists: true, readable: true, verified: true } }
}

/** Re-verify one standalone issue's business workspace, bound remote and worktree before recovery/resume. */
export async function assertStandaloneScene({ space, intake, execution = null, workspaceRegistry = null, env = process.env, exec = execFileAsync } = {}) {
  const binding = resolveStandaloneBinding(space, intake, workspaceRegistry)
  assertExecutionMatchesIntake(execution, space, intake)
  const checked = await inspectGitSceneAsync({
    exec, env, repoPath: binding.repo.workspacePath, remoteName: binding.remoteName, repo: binding.repo,
    repoCommonDir: null, worktreePath: worktreePathOf(execution),
  })
  if (checked.worktree) await assertRegisteredBranchAsync(exec, execution, env)
  return { ok: true, spaceId: space.id, workspaceId: binding.repo.workspaceId, repoKey: intake.repoKey, ownerId: binding.meta.ownerId, ...checked }
}

async function assertRegisteredBranchAsync(exec, execution, env) {
  if (!execution?.branch) return
  const branch = await gitAsync(exec, execution.worktreePath, ['symbolic-ref', '--quiet', 'HEAD'], env)
  if (!branch.ok || branch.stdout !== 'refs/heads/' + execution.branch) {
    fail('STANDALONE_WORKTREE_MISMATCH', '独立单工作树当前分支与登记分支不一致，拒绝恢复或续做。')
  }
}

function gitSync(cwd, args, env) {
  try {
    const stdout = execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    return { ok: true, stdout }
  } catch { return { ok: false, stdout: '' } }
}

function assertRegisteredBranch(execution, env) {
  if (!execution?.branch) return
  const branch = gitSync(execution.worktreePath, ['symbolic-ref', '--quiet', 'HEAD'], env)
  if (!branch.ok || branch.stdout !== 'refs/heads/' + execution.branch) {
    fail('STANDALONE_WORKTREE_MISMATCH', '独立单工作树当前分支与登记分支不一致，拒绝恢复或续做。')
  }
}

/** Synchronous equivalent used before reserving or sending a continuation. */
export function assertStandaloneSceneSync({ space, intake, execution = null, workspaceRegistry = null, env = process.env } = {}) {
  const binding = resolveStandaloneBinding(space, intake, workspaceRegistry)
  assertExecutionMatchesIntake(execution, space, intake)
  const repoPath = binding.repo.workspacePath
  let repoStat = null
  try { repoStat = fs.statSync(repoPath) } catch { repoStat = null }
  if (!repoStat?.isDirectory()) fail('STANDALONE_WORKSPACE_UNREADABLE', '业务仓工作区目录不存在或不可读：' + repoPath)
  const top = assertGitOk(gitSync(repoPath, ['rev-parse', '--show-toplevel'], env), 'STANDALONE_WORKSPACE_UNREADABLE', '业务仓工作区不是可读的 Git 仓库：' + repoPath)
  if (comparable(top) !== comparable(repoPath)) fail('STANDALONE_WORKSPACE_MISMATCH', '业务仓工作区不是 Git 仓库根目录，原现场未确认：' + repoPath)
  const remoteRaw = assertGitOk(gitSync(repoPath, ['remote', 'get-url', '--all', binding.remoteName], env), 'STANDALONE_REMOTE_UNREADABLE', '无法读取业务仓远端 ' + binding.remoteName + ' 的有效地址；原现场未确认。')
  assertBoundRemoteUrls(remoteRaw, binding.repo, binding.remoteName)
  const commonRel = assertGitOk(gitSync(repoPath, ['rev-parse', '--git-common-dir'], env), 'STANDALONE_WORKSPACE_UNREADABLE', '无法读取业务仓 Git 公共目录。')
  const common = comparable(path.resolve(comparable(repoPath), commonRel))
  const worktreePath = worktreePathOf(execution)
  if (!worktreePath) return { ok: true, spaceId: space.id, workspaceId: binding.repo.workspaceId, repoKey: intake.repoKey, ownerId: binding.meta.ownerId, repoPath: comparable(repoPath), repoCommonDir: common, worktree: null }
  let wtStat = null
  try { wtStat = fs.statSync(worktreePath) } catch { wtStat = null }
  if (!wtStat?.isDirectory()) fail('STANDALONE_WORKTREE_UNREADABLE', '独立单登记工作树不可读或缺失，续做等待用户核对原现场。')
  const wt = comparable(worktreePath)
  if (wt === comparable(repoPath)) fail('STANDALONE_WORKTREE_MISMATCH', '独立单执行现场指向业务仓主检出而非独立工作树，拒绝续做。')
  const wtTopRes = gitSync(wt, ['rev-parse', '--show-toplevel'], env)
  if (!wtTopRes.ok) fail('STANDALONE_WORKTREE_UNREADABLE', '独立单工作树 Git 现场不可读，续做等待。')
  if (comparable(wtTopRes.stdout) !== wt) fail('STANDALONE_WORKTREE_MISMATCH', '独立单工作树根目录与登记路径不一致，原现场未确认。')
  const wtCommonRel = assertGitOk(gitSync(wt, ['rev-parse', '--git-common-dir'], env), 'STANDALONE_WORKTREE_UNREADABLE', '无法读取独立单工作树 Git 公共目录。')
  if (comparable(path.resolve(wt, wtCommonRel)) !== common) fail('STANDALONE_WORKTREE_MISMATCH', '独立单工作树不属于该业务仓 Git 仓库（可能指向协调仓或其他仓库），拒绝续做。')
  const wtRemoteRaw = assertGitOk(gitSync(wt, ['remote', 'get-url', '--all', binding.remoteName], env), 'STANDALONE_REMOTE_UNREADABLE', '无法读取独立单工作树远端 ' + binding.remoteName + ' 的有效地址。')
  assertBoundRemoteUrls(wtRemoteRaw, binding.repo, binding.remoteName)
  assertRegisteredBranch(execution, env)
  return { ok: true, spaceId: space.id, workspaceId: binding.repo.workspaceId, repoKey: intake.repoKey, ownerId: binding.meta.ownerId, repoPath: comparable(repoPath), repoCommonDir: common, worktree: { path: wt, exists: true, readable: true, verified: true } }
}
