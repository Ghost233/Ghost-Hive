import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseRemoteUrl, sanitizeRemoteUrl } from './inspect.js'

const execFileAsync = promisify(execFile)

export class ManualChangeError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ManualChangeError'
    this.code = code
  }
}

async function git(exec, cwd, args, options = {}) {
  try {
    const result = await exec('git', ['-C', cwd, '--no-optional-locks', ...args], {
      timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
      ...options,
      env: { ...process.env, ...options.env, GIT_OPTIONAL_LOCKS: '0' },
    })
    return { ok: true, code: 0, stdout: String(result?.stdout ?? ''), stderr: String(result?.stderr ?? '') }
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'number' ? error.code : null,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? ''),
    }
  }
}

function canonical(dir) {
  try { return fs.realpathSync(dir) } catch { return null }
}

function parsePorcelain(text) {
  const entries = []
  for (const line of String(text ?? '').split('\n')) {
    if (line.length < 4) continue
    const code = line.slice(0, 2)
    let entryPath = line.slice(3)
    // Rename/copy entries read "orig -> new"; keep the working-tree path.
    const arrow = entryPath.indexOf(' -> ')
    if (arrow >= 0) entryPath = entryPath.slice(arrow + 4)
    entries.push({ code, path: entryPath })
  }
  return entries
}

/**
 * Compare one registered review scene with the live worktree and classify the
 * drift. Only recorded Hive state (registered branch, base commit, bound
 * candidate and rounds) is trusted; Git authorship is never used to attribute
 * commits, so every forward commit the record cannot explain is reported as a
 * manual/unattributed change and preserved as-is.
 *
 * scene = { branch, baseCommit, currentCandidateCommit }
 * boundRemote = { host, owner, repo } | null — the registered repository
 * identity. The saved remote state is only read (ls-remote, never fetch) when
 * the worktree's upstream remote still resolves to this identity; a replaced,
 * unparseable or unknown remote never gets a connection attempt and its state
 * stays 待核实.
 */
export async function inspectSceneDrift({ exec = execFileAsync, worktreePath, scene, boundRemote = null }) {
  const conflicts = []
  const real = canonical(worktreePath)
  if (!real) {
    return { path: worktreePath, head: null, branch: null, candidate: scene?.currentCandidateCommit ?? null, uncommitted: [], manualCommits: [], changedFiles: [], upstream: null, baseIntact: null, advanced: false, conflicts: ['待审工作树不存在，无法识别现场。'], explainable: false, summary: '工作树缺失' }
  }
  const headResult = await git(exec, real, ['rev-parse', 'HEAD'])
  if (!headResult.ok) {
    return { path: real, head: null, branch: null, candidate: scene?.currentCandidateCommit ?? null, uncommitted: [], manualCommits: [], changedFiles: [], upstream: null, baseIntact: null, advanced: false, conflicts: ['无法读取工作树 HEAD，无法识别现场。'], explainable: false, summary: 'HEAD 不可读' }
  }
  const head = headResult.stdout.trim()

  const branchResult = await git(exec, real, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const detached = !branchResult.ok
  const branch = detached ? null : branchResult.stdout.trim()

  const statusResult = await git(exec, real, ['status', '--porcelain=v1', '--untracked-files=all'])
  const uncommitted = statusResult.ok ? parsePorcelain(statusResult.stdout) : []
  if (!statusResult.ok) conflicts.push('无法读取工作树未提交状态。')

  let baseIntact = null
  if (scene?.baseCommit) {
    const base = await git(exec, real, ['merge-base', '--is-ancestor', scene.baseCommit, 'HEAD'])
    if (base.ok) baseIntact = true
    else if (base.code === 1) { baseIntact = false; conflicts.push(`登记起点 ${scene.baseCommit} 已不是工作树 HEAD 的祖先，分支可能被回退或改写。`) }
    else conflicts.push('无法核对登记起点与工作树 HEAD 的祖先关系。')
  }

  let advanced = false
  const candidate = scene?.currentCandidateCommit ?? null
  if (detached) conflicts.push('工作树处于 detached HEAD，无法按登记分支识别现场。')
  if (scene?.branch && branch !== scene.branch) {
    conflicts.push(`工作树当前分支 ${branch ?? '（detached）'} 与登记分支 ${scene.branch} 不一致。`)
  }
  if (candidate && head !== candidate) {
    const ancestry = await git(exec, real, ['merge-base', '--is-ancestor', candidate, 'HEAD'])
    if (ancestry.ok) {
      advanced = true
    } else if (ancestry.code === 1) {
      conflicts.push(`候选 ${candidate} 已不再是 HEAD 的祖先；审查证据绑定的提交在工作树中找不到对应前进关系。`)
    } else {
      conflicts.push('无法核对候选与 HEAD 的前进关系。')
    }
  }

  let manualCommits = []
  let changedFiles = []
  if (advanced) {
    const logOutput = await git(exec, real, ['log', '--format=%H%x00%s', `${candidate}..HEAD`])
    if (logOutput.ok) {
      manualCommits = logOutput.stdout.split('\n').filter(Boolean).map(line => {
        const index = line.indexOf('\0')
        return { commit: index < 0 ? line : line.slice(0, index), subject: index < 0 ? '' : line.slice(index + 1) }
      })
    }
    const diffOutput = await git(exec, real, ['diff', '--name-only', `${candidate}..HEAD`])
    if (diffOutput.ok) changedFiles = diffOutput.stdout.split('\n').filter(Boolean)
  }

  // Read-only view of the saved remote state; Hive never fetches or resets here.
  // The local tracking ref only moves on fetch, so it is compared against a
  // direct ls-remote read (no local ref writes, remote stays untouched).
  let upstream = null
  const upstreamRef = await git(exec, real, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (upstreamRef.ok) {
    const ref = upstreamRef.stdout.trim()
    const counts = await git(exec, real, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
    let ahead = 0
    let behind = 0
    if (counts.ok) {
      const [aheadText, behindText] = counts.stdout.trim().split(/\s+/)
      ahead = Number.parseInt(aheadText, 10)
      behind = Number.parseInt(behindText, 10)
      if (!Number.isSafeInteger(ahead)) ahead = 0
      if (!Number.isSafeInteger(behind)) behind = 0
    }
    const remoteName = ref.slice(0, ref.indexOf('/'))
    const remoteBranch = ref.slice(remoteName.length + 1)
    const localTracking = await git(exec, real, ['rev-parse', `refs/remotes/${ref}`])
    // The upstream remote must still resolve to the registered repository
    // identity before any read; a replaced or unparseable remote gets no
    // connection attempt at all and its saved state stays 待核实.
    let remoteVerified = false
    let remoteMismatch = false
    if (boundRemote?.host && boundRemote?.owner && boundRemote?.repo && remoteName) {
      // Verify the address git would actually read from: `ls-remote <name>`
      // applies url-rewriting (insteadOf), so the effective URLs reported by
      // `remote get-url --all` must all resolve to the bound identity before
      // any read; otherwise refuse without a connection attempt.
      const urlsResult = await git(exec, real, ['remote', 'get-url', '--all', remoteName])
      const urls = urlsResult.ok ? urlsResult.stdout.split('\n').map(item => item.trim()).filter(Boolean) : []
      const matches = url => {
        const parsed = parseRemoteUrl(sanitizeRemoteUrl(url))
        return Boolean(parsed
          && parsed.host?.toLowerCase() === boundRemote.host.toLowerCase()
          && parsed.owner?.toLowerCase() === boundRemote.owner.toLowerCase()
          && parsed.repo?.toLowerCase() === boundRemote.repo.toLowerCase())
      }
      remoteVerified = urls.length > 0 && urls.every(matches)
      remoteMismatch = urls.length > 0 && !remoteVerified
    }
    let remoteHead = null
    let remoteChecked = false
    if (remoteVerified) {
      // GIT_TERMINAL_PROMPT=0 keeps a credential-less read from hanging; no fetch.
      const remoteRead = await git(exec, real, ['ls-remote', remoteName, `refs/heads/${remoteBranch}`], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 30_000 })
      remoteChecked = remoteRead.ok
      if (remoteRead.ok && remoteRead.stdout.trim() !== '') remoteHead = remoteRead.stdout.trim().split(/\s+/)[0]
    }
    upstream = {
      ref,
      ahead,
      behind,
      remoteHead,
      remoteChecked,
      remoteVerified,
      remoteMismatch,
      remoteMoved: remoteChecked && remoteHead !== null && localTracking.ok && remoteHead !== localTracking.stdout.trim(),
    }
  }

  const explainable = conflicts.length === 0
  const parts = []
  if (uncommitted.length > 0) parts.push(`${uncommitted.length} 处未提交改动（原样保留，不构成候选）`)
  if (manualCommits.length > 0) parts.push(`候选之后新增 ${manualCommits.length} 个登记外提交（按人工/来源不明处理并保留）`)
  if (upstream?.remoteMoved) parts.push(`远端 ${upstream.ref} 已保存本地跟踪引用没有的提交（身份核实后 ls-remote 只读观察到，未取回、未重置）`)
  else if (upstream && upstream.remoteVerified === false) parts.push(`远端 ${upstream.ref} 与登记身份不一致或无法解析，未发起只读连接，远端状态待核实`)
  else if (upstream && !upstream.remoteChecked) parts.push(`远端 ${upstream.ref} 暂不可达，仅依据本地跟踪引用观察，远端状态待核实`)
  if (parts.length === 0) parts.push('现场与登记一致')
  const summary = parts.join('；')
  return { path: real, head, branch, candidate, uncommitted, manualCommits, changedFiles, upstream, baseIntact, advanced, conflicts, explainable, summary }
}

/**
 * Decide which prior review evidence the drift invalidates. Native test runs
 * are bound to one candidate commit, so every run recorded at another commit
 * is stale; findings are split by whether the drift touched the file they
 * locate. Nothing is deleted: the scope is recorded for the re-review.
 */
export function planReverification({ drift, rounds }) {
  const priorRounds = Array.isArray(rounds) ? rounds : []
  const head = drift?.head ?? null
  const files = new Set(drift?.changedFiles ?? [])
  const staleTests = []
  const touchedFindings = []
  const untouchedFindings = []
  for (const round of priorRounds) {
    for (const test of round.tests ?? []) {
      if (test?.native?.head !== head) {
        staleTests.push({ round: round.round, command: test.command, head: test.native?.head ?? null })
      }
    }
    for (const finding of round.findings ?? []) {
      const location = typeof finding.location === 'string' ? finding.location : ''
      const file = location.split(':')[0].trim()
      const entry = { round: round.round, findingId: finding.id, location, file }
      if (file !== '' && files.has(file)) touchedFindings.push(entry)
      else untouchedFindings.push(entry)
    }
  }
  return { staleTests, touchedFindings, untouchedFindings }
}

/**
 * A conflict pause blocks the related review operations until the scene reads
 * clean again; the pause and its resolution stay in the record as explainable
 * evidence. Never infers "no pause" from a missing list.
 */
export function pausedManualChange(record) {
  const entries = Array.isArray(record?.manualChanges) ? record.manualChanges : []
  let paused = null
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.kind === 'conflict' && entry.effect === 'paused') paused = entry
    else if (entry.kind === 'resolved' && entry.effect === 'resolved') paused = null
  }
  return paused
}
