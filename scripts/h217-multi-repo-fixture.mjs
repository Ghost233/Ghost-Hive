#!/usr/bin/env node
// #217 isolated multi-repo fixture & single-handoff native plugin entry harness.
// - Refuses to overwrite an existing --out directory.
// - Creates 3 local bare git remotes + local checkouts with run-empty-check style
//   isolated git credential.helper routes (zero real credentials, zero network).
// - Installs strict local gh & git wrappers (fetch/push/pull/ls-remote/clone strictly
//   rewritten to whitelisted local bare repos; non-whitelisted remotes refused).
// - Uses node --import ./scripts/h217-resolve-hooks.mjs for @deepseek-ai/* resolution (no symlinks).
// - Never nudges, never substitutes review/delivery decisions, never fabricates success receipts.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadEvidenceBundleFromDir } from './h217-verify-evidence.mjs'
import { iterationBranchName } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FAKE_GH_SCRIPT = path.join(REPO, 'scripts', 'h217-fake-gh.mjs')
const PLUGIN_ENTRY = path.join(REPO, 'plugin', 'dsh-ghost-hive', 'index.js')
const SAFE_CONFIG_DIR_RE = /^[A-Za-z0-9_./:=+,-]+$/

function findRealGit(excludeDir = null) {
  const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    if (excludeDir && path.resolve(dir) === path.resolve(excludeDir)) continue
    const candidate = path.join(dir, 'git')
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // continue
    }
  }
  return execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
}

function git(realGit, cwd, args, env) {
  return execFileSync(realGit, ['-C', cwd, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function existsAny(target) {
  try {
    fs.lstatSync(target)
    return true
  } catch {
    return false
  }
}

function initLocalRepo({ realGit, bareDir, checkoutDir, name, login, profileDir, gitEnv }) {
  fs.mkdirSync(bareDir, { recursive: true })
  fs.mkdirSync(checkoutDir, { recursive: true })
  fs.mkdirSync(profileDir, { recursive: true })
  fs.writeFileSync(
    path.join(profileDir, 'profile.json'),
    JSON.stringify({ login, synthetic: true, realCredentials: false }, null, 2),
  )
  execFileSync(realGit, ['init', '--bare', '--initial-branch=dev', bareDir], { env: gitEnv, stdio: 'pipe' })
  execFileSync(realGit, ['init', '--initial-branch=dev', checkoutDir], { env: gitEnv, stdio: 'pipe' })
  git(realGit, checkoutDir, ['config', 'user.name', 'Hive Fixture'], gitEnv)
  git(realGit, checkoutDir, ['config', 'user.email', 'fixture@local.invalid'], gitEnv)
  git(realGit, checkoutDir, ['config', 'credential.https://github.com.username', login], gitEnv)
  // Exact run-empty-check.mjs / inspect.js supported helper format (no spaces/non-ASCII in GH_CONFIG_DIR).
  const helper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profileDir} /nonexistent/repo-config/gh auth git-credential`
  git(realGit, checkoutDir, ['config', 'credential.https://github.com.helper', helper], gitEnv)
  fs.writeFileSync(path.join(checkoutDir, 'README.md'), `# fixture-org/${name}\n\nIsolated synthetic fixture for Ghost-Hive #217.\n`)
  fs.writeFileSync(path.join(checkoutDir, '.ghswitch'), `${login}\n`)
  fs.writeFileSync(path.join(checkoutDir, '.gitignore'), '.worktree/\n')
  git(realGit, checkoutDir, ['add', 'README.md', '.ghswitch', '.gitignore'], gitEnv)
  git(realGit, checkoutDir, ['commit', '-m', `chore: seed fixture-org/${name}`], gitEnv)
  git(realGit, checkoutDir, ['remote', 'add', 'origin', `https://github.com/fixture-org/${name}.git`], gitEnv)
  execFileSync(realGit, ['-C', checkoutDir, 'push', bareDir, 'refs/heads/dev:refs/heads/dev'], { env: gitEnv, stdio: 'pipe' })
  execFileSync(realGit, ['-C', checkoutDir, 'update-ref', 'refs/remotes/origin/dev', 'HEAD'], { env: gitEnv, stdio: 'pipe' })
  return git(realGit, checkoutDir, ['rev-parse', 'HEAD'], gitEnv)
}

function writeBinWrappers(binDir, bareRepos, realGit) {
  fs.mkdirSync(binDir, { recursive: true })
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_GH_SCRIPT}" "$@"\n`)
  fs.chmodSync(ghPath, 0o755)

  const urlMap = {}
  const allowedBare = []
  for (const [fullRepo, bareDir] of Object.entries(bareRepos)) {
    const resolvedBare = path.resolve(bareDir)
    urlMap[`https://github.com/${fullRepo}.git`] = resolvedBare
    urlMap[`https://github.com/${fullRepo}`] = resolvedBare
    allowedBare.push(resolvedBare)
  }

  const gitWrapper = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    "import { spawnSync, execFileSync } from 'node:child_process'",
    `const REAL_GIT = ${JSON.stringify(realGit)}`,
    `const URL_MAP = ${JSON.stringify(urlMap)}`,
    `const ALLOWED_BARE = new Set(${JSON.stringify(allowedBare)})`,
    "const GIT_LOG = process.env.HIVE_H217_GIT_LOG || ''",
    "function logEvent(entry) {",
    "  if (!GIT_LOG) return",
    "  fs.mkdirSync(path.dirname(GIT_LOG), { recursive: true })",
    "  fs.appendFileSync(GIT_LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\\n')",
    "}",
    "function refuse(subcmd, target, reason) {",
    "  logEvent({ subcmd, target, decision: 'refused', reason })",
    "  process.stderr.write(`h217-fake-git: refused non-whitelisted remote (${reason}): ${target}\\n`)",
    "  process.exit(3)",
    "}",
    "function looksLikeUrl(s) {",
    "  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\\/\\//.test(s) || /^[^/\\s]+@[^:/\\s]+:/.test(s)",
    "}",
    "function resolveAllowedUrlOrPath(raw, cwd) {",
    "  const trimmed = String(raw ?? '').trim()",
    "  if (Object.prototype.hasOwnProperty.call(URL_MAP, trimmed)) return URL_MAP[trimmed]",
    "  if (trimmed.startsWith('file://')) {",
    "    try {",
    "      const p = path.resolve(new URL(trimmed).pathname)",
    "      if (ALLOWED_BARE.has(p)) return p",
    "    } catch {}",
    "    return null",
    "  }",
    "  if (looksLikeUrl(trimmed)) return null",
    "  const resolved = path.resolve(cwd, trimmed)",
    "  if (ALLOWED_BARE.has(resolved)) return resolved",
    "  return null",
    "}",
    "function resolveTarget(raw, cwd, isPush, subcmd) {",
    "  const direct = resolveAllowedUrlOrPath(raw, cwd)",
    "  if (direct) return direct",
    "  if (looksLikeUrl(raw)) refuse(subcmd, raw, 'url-not-whitelisted')",
    "  if (raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../') || fs.existsSync(path.resolve(cwd, raw))) {",
    "    refuse(subcmd, raw, 'path-not-whitelisted')",
    "  }",
    "  const remoteArgs = isPush ? ['-C', cwd, 'remote', 'get-url', '--push', raw] : ['-C', cwd, 'remote', 'get-url', raw]",
    "  let url = ''",
    "  try {",
    "    url = execFileSync(REAL_GIT, remoteArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()",
    "  } catch {",
    "    refuse(subcmd, raw, 'unknown-remote')",
    "  }",
    "  const mapped = resolveAllowedUrlOrPath(url, cwd)",
    "  if (!mapped) refuse(subcmd, `${raw}->${url}`, 'remote-url-not-whitelisted')",
    "  return mapped",
    "}",
    "const args = process.argv.slice(2)",
    "const GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix'])",
    "let cwd = process.cwd()",
    "let subIdx = -1",
    "for (let i = 0; i < args.length; i += 1) {",
    "  const tok = args[i]",
    "  if (tok === '--') { subIdx = i + 1; break }",
    "  if (tok === '-C' && i + 1 < args.length) { cwd = path.resolve(cwd, args[i + 1]); i += 1; continue }",
    "  if (GLOBAL_VALUE_FLAGS.has(tok) && i + 1 < args.length) { i += 1; continue }",
    "  if (tok.startsWith('-')) continue",
    "  subIdx = i",
    "  break",
    "}",
    "const subcmd = subIdx >= 0 ? args[subIdx] : ''",
    "const TRANSFER_CMDS = new Set(['fetch', 'push', 'pull', 'ls-remote', 'clone'])",
    "if (TRANSFER_CMDS.has(subcmd)) {",
    "  const VALUE_FLAGS = new Set(['--upload-pack', '--receive-pack', '--exec', '--repo', '-o', '--push-option', '--depth', '--shallow-since', '--shallow-exclude', '--jobs', '-j', '--refmap', '--branch', '-b', '--origin', '--reference', '--filter', '--server-option', '--recurse-submodules-default'])",
    "  let posIdx = -1",
    "  for (let i = subIdx + 1; i < args.length; i += 1) {",
    "    const tok = args[i]",
    "    if (tok === '--') { if (i + 1 < args.length) posIdx = i + 1; break }",
    "    if (tok.startsWith('--repo=')) {",
    "      const rawRepo = tok.slice('--repo='.length)",
    "      const mapped = resolveTarget(rawRepo, cwd, subcmd === 'push', subcmd)",
    "      args[i] = `--repo=${mapped}`",
    "      logEvent({ subcmd, target: rawRepo, resolvedTarget: mapped, decision: 'allowed-local-bare' })",
    "      continue",
    "    }",
    "    if (tok === '--repo' && i + 1 < args.length) {",
    "      const rawRepo = args[i + 1]",
    "      const mapped = resolveTarget(rawRepo, cwd, subcmd === 'push', subcmd)",
    "      args[i + 1] = mapped",
    "      logEvent({ subcmd, target: rawRepo, resolvedTarget: mapped, decision: 'allowed-local-bare' })",
    "      i += 1",
    "      continue",
    "    }",
    "    if (VALUE_FLAGS.has(tok) && i + 1 < args.length) { i += 1; continue }",
    "    if (tok.startsWith('-')) continue",
    "    posIdx = i",
    "    break",
    "  }",
    "  for (let i = subIdx + 1; i < args.length; i += 1) {",
    "    if (i === posIdx) continue",
    "    if (looksLikeUrl(args[i]) && !resolveAllowedUrlOrPath(args[i], cwd)) {",
    "      refuse(subcmd, args[i], 'extra-url-not-whitelisted')",
    "    }",
    "  }",
    "  if (posIdx >= 0) {",
    "    const original = args[posIdx]",
    "    const mapped = resolveTarget(original, cwd, subcmd === 'push', subcmd)",
    "    args[posIdx] = mapped",
    "    logEvent({ subcmd, target: original, resolvedTarget: mapped, decision: 'allowed-local-bare' })",
    "  } else if (subcmd !== 'clone') {",
    "    const mapped = resolveTarget('origin', cwd, subcmd === 'push', subcmd)",
    "    args.splice(subIdx + 1, 0, mapped)",
    "    logEvent({ subcmd, target: 'origin', resolvedTarget: mapped, decision: 'allowed-local-bare' })",
    "  }",
    "} else if (subcmd !== 'config' && subcmd !== 'remote') {",
    "  for (let i = subIdx + 1; i < args.length; i += 1) {",
    "    if (looksLikeUrl(args[i]) && !resolveAllowedUrlOrPath(args[i], cwd)) {",
    "      refuse(subcmd, args[i], 'url-not-whitelisted')",
    "    }",
    "  }",
    "}",
    "const res = spawnSync(REAL_GIT, args, { stdio: 'inherit', env: process.env })",
    "process.exit(res.status ?? 1)",
    "",
  ].join('\n')
  const gitPath = path.join(binDir, 'git')
  fs.writeFileSync(gitPath, gitWrapper)
  fs.chmodSync(gitPath, 0o755)
}

export async function createH217MultiRepoFixture({ outDir } = {}) {
  let root
  if (outDir) {
    root = path.resolve(outDir)
    if (existsAny(root)) {
      throw new Error(`h217-multi-repo-fixture: refusing to overwrite existing output directory: ${root}`)
    }
    fs.mkdirSync(root, { recursive: true })
  } else {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-multi-repo-'))
  }

  const bareRoot = path.join(root, 'bare')
  const workspaceDir = path.join(root, 'workspace')
  const stateDir = path.join(root, 'state')
  const dshHome = path.join(root, 'dsh-home')
  const binDir = path.join(root, 'bin')
  const ghProfilesDir = path.join(root, 'gh-profiles')
  if (!SAFE_CONFIG_DIR_RE.test(ghProfilesDir)) {
    throw new Error(`h217-multi-repo-fixture: output directory must be ASCII without spaces for credential.helper route: ${ghProfilesDir}`)
  }
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(dshHome, { recursive: true })
  fs.mkdirSync(ghProfilesDir, { recursive: true })

  const realGit = findRealGit(binDir)
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Hive Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@local.invalid',
    GIT_COMMITTER_NAME: 'Hive Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@local.invalid',
  }

  const repoSpecs = [
    { name: 'coord', login: 'fixture-alice' },
    { name: 'repo-a', login: 'fixture-bob' },
    { name: 'repo-b', login: 'fixture-carol' },
  ]
  const bareRepos = {}
  const checkouts = {}
  const baseCommits = {}
  const iterationBranches = {}
  const ghProfiles = {}
  for (const { name, login } of repoSpecs) {
    const fullRepo = `fixture-org/${name}`
    const bareDir = path.join(bareRoot, `${name}.git`)
    const checkoutDir = path.join(workspaceDir, name)
    const profileDir = path.join(ghProfilesDir, login)
    baseCommits[fullRepo] = initLocalRepo({ realGit, bareDir, checkoutDir, name, login, profileDir, gitEnv })
    // The simulated service hosts an empty PR target before the initial handoff.
    // Hive still owns local iteration creation, candidate pushes and all merges.
    if (name !== 'coord') {
      const branch = iterationBranchName('github.com/fixture-org/coord', 100)
      iterationBranches[`${fullRepo}@${branch}`] = { name: branch, protected: true }
      git(realGit, bareDir, ['update-ref', 'refs/heads/' + branch, baseCommits[fullRepo], ''], gitEnv)
    }
    bareRepos[fullRepo] = bareDir
    checkouts[fullRepo] = checkoutDir
    ghProfiles[login] = profileDir
  }

  writeBinWrappers(binDir, bareRepos, realGit)

  const ghStorePath = path.join(root, 'gh-store.json')
  const ghLogPath = path.join(root, 'gh-audit.jsonl')
  const gitLogPath = path.join(root, 'git-audit.jsonl')
  const nativeEventsPath = path.join(root, 'native-events.jsonl')
  const headC = baseCommits['fixture-org/repo-b']

  const initialGhStore = {
    nextId: 1000,
    issues: {
      'fixture-org/coord#100': {
        number: 100,
        title: '[H217 Synthetic] Multi-repo unattended delivery iteration',
        state: 'open',
        body: [
          'Synthetic isolated acceptance main issue (NOT a real GitHub issue).',
          '- [ ] fixture-org/repo-a#1 (Task A: normalize whitespace)',
          '- [ ] fixture-org/repo-a#2 (Task B: count Unicode code points)',
          '- [ ] fixture-org/repo-b#3 (Task C: label normalized text)',
        ].join('\n'),
        user: { login: 'hive-user-fixture' },
        html_url: 'https://github.com/fixture-org/coord/issues/100',
      },
      'fixture-org/repo-a#1': {
        number: 1,
        title: 'Task A: normalize whitespace',
        state: 'open',
        body: 'Synthetic Task A.',
        user: { login: 'hive-user-fixture' },
        html_url: 'https://github.com/fixture-org/repo-a/issues/1',
      },
      'fixture-org/repo-a#2': {
        number: 2,
        title: 'Task B: count Unicode code points',
        state: 'open',
        body: 'Synthetic Task B.',
        user: { login: 'hive-user-fixture' },
        html_url: 'https://github.com/fixture-org/repo-a/issues/2',
      },
      'fixture-org/repo-b#3': {
        number: 3,
        title: 'Task C: label normalized text',
        state: 'open',
        body: 'Synthetic Task C.',
        user: { login: 'hive-user-fixture' },
        html_url: 'https://github.com/fixture-org/repo-b/issues/3',
      },
    },
    comments: {},
    prs: {
      'fixture-org/repo-b#3': {
        number: 3,
        title: 'Task C: add label formatting',
        state: 'open',
        merged: false,
        head: { ref: 'issue/3-task-c', sha: headC },
        base: { ref: 'dev' },
        html_url: 'https://github.com/fixture-org/repo-b/pull/3',
      },
    },
    checkRuns: {
      [`fixture-org/repo-b@${headC}`]: [
        { name: 'ci/unit', status: 'completed', conclusion: 'failure', started_at: new Date().toISOString() },
      ],
    },
    branches: {
      ...iterationBranches,
      'fixture-org/coord@dev': { name: 'dev', commit: { sha: baseCommits['fixture-org/coord'] }, protected: true },
      'fixture-org/repo-a@dev': { name: 'dev', commit: { sha: baseCommits['fixture-org/repo-a'] }, protected: true },
      'fixture-org/repo-b@dev': { name: 'dev', commit: { sha: headC }, protected: true },
    },
    // Required checks are classic branch protection. An additional active
    // ruleset is a distinct, unsupported constraint and must still block.
    rules: {},
    events: [],
  }
  fs.writeFileSync(ghStorePath, JSON.stringify(initialGhStore, null, 2))
  fs.writeFileSync(ghLogPath, '')
  fs.writeFileSync(gitLogPath, '')

  const manifest = {
    schema: 'ghost-hive-h217-fixture/v1',
    createdAt: new Date().toISOString(),
    root,
    dshHome,
    stateDir,
    workspaceDir,
    binDir,
    ghProfilesDir,
    ghProfiles,
    ghStorePath,
    ghLogPath,
    gitLogPath,
    nativeEventsPath,
    spaceId: null,
    mainIssue: 'github.com/fixture-org/coord#100',
    remoteUrls: repoSpecs.map(({ name }) => `https://github.com/fixture-org/${name}.git`),
    bareRepos,
    checkouts,
    baseCommits,
    capacity: {
      configuredDevSlots: 2,
      totalTasks: 3,
    },
    models: {
      supervision: { provider: 'magpie-responses', model: 'codex/gpt-6-luna' },
      sol: { independent: true },
    },
    presetAuthorization: {
      scope: 'fixture-org/*',
      mode: 'synthetic-isolated-only',
      widePermissions: false,
      bypassApprovals: false,
    },
    knownGaps: [
      'This isolated preflight uses simulated session services and ends after intake. It does not run real models or establish unattended delivery.',
    ],
  }

  fs.writeFileSync(path.join(root, 'fixture-manifest.json'), JSON.stringify(manifest, null, 2))
  return manifest
}



export async function submitSingleHandoffToNativeEntry(manifest, { canaryAmbientToken = null } = {}) {
  const captured = []
  const noop = () => {}
  const managerSessionId = 'h217-manager-session-1'
  const fakeUserTurnText = '接管 fixture-org/coord#100 并开工'
  const workspaces = [
    { id: 'ws-coord', title: 'coord', path: manifest.checkouts['fixture-org/coord'], sessionIds: [managerSessionId] },
    { id: 'ws-repo-a', title: 'repo-a', path: manifest.checkouts['fixture-org/repo-a'], sessionIds: [] },
    { id: 'ws-repo-b', title: 'repo-b', path: manifest.checkouts['fixture-org/repo-b'], sessionIds: [] },
  ]
  const managerEvents = [
    { seq: 1, sessionId: managerSessionId, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, sessionId: managerSessionId, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: fakeUserTurnText }] } },
  ]
  const managerSession = {
    id: managerSessionId,
    workspaceId: 'ws-coord',
    header: { id: managerSessionId, cwd: manifest.checkouts['fixture-org/coord'], permissionPreset: 'workspace-write' },
    readEvents: async () => managerEvents,
  }

  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {
      list: () => workspaces,
      get: id => workspaces.find(w => w.id === id),
      environments: null,
    },
    sessionController: {},
    sessions: { get: () => managerSession },
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: noop,
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }

  const envKeys = [
    'PATH', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_ALLOW_PROTOCOL',
    'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_DEBUG', 'GH_CONFIG_DIR',
    'HIVE_H217_GH_STORE', 'HIVE_H217_GH_LOG', 'HIVE_H217_GIT_LOG', 'HIVE_H217_BARE_MAP', 'HIVE_H217_GH_PROFILES',
  ]
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]))

  process.env.PATH = `${manifest.binDir}:${savedEnv.PATH ?? ''}`
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_ALLOW_PROTOCOL = 'file'
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_ENTERPRISE_TOKEN
  delete process.env.GITHUB_ENTERPRISE_TOKEN
  delete process.env.GH_DEBUG
  delete process.env.GH_CONFIG_DIR
  if (canaryAmbientToken) process.env.GH_TOKEN = canaryAmbientToken
  else delete process.env.GH_TOKEN
  process.env.HIVE_H217_GH_STORE = manifest.ghStorePath
  process.env.HIVE_H217_GH_LOG = manifest.ghLogPath
  process.env.HIVE_H217_GIT_LOG = manifest.gitLogPath
  process.env.HIVE_H217_BARE_MAP = JSON.stringify(manifest.bareRepos)
  process.env.HIVE_H217_GH_PROFILES = JSON.stringify(manifest.ghProfiles)

  try {
    const { apply } = await import(pathToFileURL(PLUGIN_ENTRY).href)
    const { waitForReconciliation } = await import('../tests/resume-management.mjs')
    const { hiveRemote } = apply(ctx, { stateDir: manifest.stateDir })
    await waitForReconciliation(captured.find(tool => tool.name === 'hive_lifecycle'))
    const status = await hiveRemote.schedulingStatus()
    await hiveRemote.changeScheduling('resume', status, true)

    const registeredTools = captured.map(t => t.name)
    const createSpaceTool = captured.find(t => t.name === 'hive_create_space')
    const enableMultiTool = captured.find(t => t.name === 'hive_enable_multi_repo')
    const bindTool = captured.find(t => t.name === 'hive_bind_workspace')
    const takeoverTool = captured.find(t => t.name === 'hive_takeover_issue')

    const execCtx = {
      agent: {
        id: managerSessionId,
        workspaceId: 'ws-coord',
        cwd: manifest.checkouts['fixture-org/coord'],
        session: managerSession,
      },
    }

    const created = await createSpaceTool.execute({ name: 'H217 Synthetic', multiRepoMode: true }, execCtx)
    const spaceId = created.space.id
    await enableMultiTool.execute({ spaceId, workspaceId: 'ws-coord', devBranch: 'dev' }, execCtx)
    await bindTool.execute({ spaceId, workspaceId: 'ws-repo-a', devBranch: 'dev' }, execCtx)
    await bindTool.execute({ spaceId, workspaceId: 'ws-repo-b', devBranch: 'dev' }, execCtx)

    // Preflight uses a simulated manager turn to exercise the registered tool.
    fs.writeFileSync(
      manifest.nativeEventsPath,
      managerEvents.map(e => JSON.stringify(e)).join('\n') + '\n',
    )

    // Exactly ONE initial handoff through the real native plugin tool entry.
    // Any downstream failure is preserved verbatim; we never nudge or fake success.
    let takeoverResult = null
    let takeoverError = null
    let takeoverErrorCode = null
    try {
      takeoverResult = await takeoverTool.execute({ reference: 'fixture-org/coord#100' }, execCtx)
    } catch (error) {
      takeoverError = String(error?.message ?? error)
      takeoverErrorCode = error?.code ?? null
    }

    manifest.spaceId = spaceId
    fs.writeFileSync(path.join(manifest.root, 'fixture-manifest.json'), JSON.stringify(manifest, null, 2))
    // Write only runtime metadata; loadEvidenceBundleFromDir reads all real persisted stores directly from disk.
    fs.writeFileSync(path.join(manifest.root, 'evidence.json'), JSON.stringify({
      spaceId,
      mainIssue: manifest.mainIssue,
      worktreeRoot: REPO,
      models: manifest.models,
      interventions: [],
      tickets: [],
      deliveries: [],
      scenarios: {},
      supervisorReport: null,
    }, null, 2))
    const evidenceBundle = loadEvidenceBundleFromDir(manifest.root)

    return {
      spaceId,
      registeredTools,
      handoffCount: managerEvents.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'user').length,
      takeoverResult,
      takeoverError,
      takeoverErrorCode,
      persistedSpaces: evidenceBundle.persisted.spaces,
      persistedIntakes: evidenceBundle.persisted.intakes,
      ghLog: evidenceBundle.ghLog ?? [],
      gitLog: evidenceBundle.gitLog ?? [],
      evidenceBundle,
    }
  } finally {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const outIndex = args.indexOf('--out')
  const outDir = outIndex >= 0 ? args[outIndex + 1] : null
  const runHandoff = args.includes('--handoff')
  const manifest = await createH217MultiRepoFixture({ outDir })
  let handoff = null
  if (runHandoff) {
    handoff = await submitSingleHandoffToNativeEntry(manifest)
    if (!handoff.takeoverResult || handoff.takeoverError || handoff.handoffCount !== 1) process.exitCode = 1
  }
  process.stdout.write(JSON.stringify({
    manifestPath: path.join(manifest.root, 'fixture-manifest.json'),
    root: manifest.root,
    spaceId: manifest.spaceId,
    handoffCount: handoff?.handoffCount ?? 0,
    takeoverOk: Boolean(handoff?.takeoverResult && !handoff?.takeoverError),
    takeoverError: handoff?.takeoverError ?? null,
    takeoverErrorCode: handoff?.takeoverErrorCode ?? null,
    persistedIntakeCount: handoff?.persistedIntakes?.intakes?.length ?? 0,
    knownGaps: manifest.knownGaps,
  }, null, 2) + '\n')
}
