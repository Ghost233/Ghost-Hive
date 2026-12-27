// Controlled isolated fixture for #224 A -> B -> A repair live verification.
// Reuses h217-multi-repo-fixture and seeds a clean, reproducible defect in Task A's
// initial candidate commit on its exact Hive worktree/branch layout. No network, no
// model calls, no production store mutation.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createH217MultiRepoFixture } from '../h217-multi-repo-fixture.mjs'
import { issueBranchName, worktreeLayout } from '../../plugin/dsh-ghost-hive/lib/worktree.js'
import { parseDeliveryRequirements } from '../../plugin/dsh-ghost-hive/lib/delivery-requirements.js'

export const TAKEOVER_TEXT = '接管 fixture-org/coord#100 并开工，只处理 fixture-org/repo-a#1 fixture-org/repo-a#2'
export const TASK_A_TITLE = 'Task A: normalize whitespace'
export const TASK_B_TITLE = 'Task B: count Unicode code points'
export const TASK_A_BRANCH = issueBranchName(1, TASK_A_TITLE)
export const TASK_B_BRANCH = issueBranchName(2, TASK_B_TITLE)

// Deliberately contains a single classic, independently reproducible bug:
// checks only the immediately preceding character instead of counting contiguous
// backslashes before '"'. For even backslash counts (e.g. `\\"`), the quote IS a
// phrase delimiter, not an escaped literal quote.
export const BUGGY_NORMALIZE_SOURCE = [
  '// Search term normalizer (initial candidate under review).',
  'const ECMA_WS = /[\\u0009\\u000B\\u000C\\u0020\\u00A0\\uFEFF\\u000A\\u000D\\u2028\\u2029\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000]/',
  '',
  'export function normalize(text) {',
  "  if (typeof text !== 'string') throw new TypeError('text must be a string')",
  "  let out = ''",
  '  let inQuote = false',
  '  let pendingSpace = false',
  '  for (let i = 0; i < text.length; i += 1) {',
  '    const ch = text[i]',
  "    if (ch === '\"') {",
  "      const escaped = i > 0 && text[i - 1] === '\\\\'",
  '      if (!escaped) {',
  "        if (pendingSpace && out.length > 0) out += ' '",
  '        pendingSpace = false',
  '        inQuote = !inQuote',
  '        out += ch',
  '        continue',
  '      }',
  '    }',
  '    if (!inQuote && ECMA_WS.test(ch)) {',
  '      pendingSpace = true',
  '      continue',
  '    }',
  "    if (pendingSpace && out.length > 0) out += ' '",
  '    pendingSpace = false',
  '    out += ch',
  '  }',
  '  return out',
  '}',
  '',
].join('\n')

// Passing baseline tests that cover the happy paths, leaving even-backslash
// quote parity uncovered so real independent review can discover and reproduce it.
export const BASELINE_NORMALIZE_TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { normalize } from './normalize.mjs'",
  '',
  "test('handles empty and whitespace-only strings', () => {",
  "  assert.equal(normalize(''), '')",
  "  assert.equal(normalize('   \\t\\n\\u00A0\\uFEFF\\u2028\\u2029  '), '')",
  '})',
  '',
  "test('collapses whitespace outside quotes and preserves inside', () => {",
  '  assert.equal(normalize(\'  red   "a  b"   蓝  \'), \'red "a  b" 蓝\')',
  '  assert.equal(normalize(\'  "  keep  "  \'), \'"  keep  "\')',
  '  assert.equal(normalize(\'  "unclosed   phrase  \'), \'"unclosed   phrase  \')',
  '})',
  '',
  "test('treats odd backslash before quote as ordinary character', () => {",
  '  assert.equal(normalize(\'x\\\\" y  \'), \'x\\\\" y\')',
  '})',
  '',
  "test('does not treat U+0085 or U+200B as whitespace', () => {",
  "  assert.equal(normalize('a\\u0085b\\u200Bc'), 'a\\u0085b\\u200Bc')",
  '})',
  '',
  "test('preserves emoji and is idempotent', () => {",
  "  const once = normalize('  😀   蓝  ')",
  "  assert.equal(once, '😀 蓝')",
  '  assert.equal(normalize(once), once)',
  '})',
  '',
].join('\n')

export const DEFECT_REPRO_EXPR =
  "import { normalize } from './normalize.mjs'; const input = 'a' + String.fromCharCode(92, 92, 34) + '  b  '; const actual = normalize(input); if (actual !== input) { console.error(JSON.stringify({ input, actual, expected: input })); process.exit(1) } console.log(JSON.stringify({ input, actual, expected: input }))"

function realGitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Hive Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@local.invalid',
    GIT_COMMITTER_NAME: 'Hive Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@local.invalid',
  }
}

function git(cwd, args, env) {
  return execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

export function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

export function verifyCandidateSeed(seedDir) {
  const manifestPath = path.join(seedDir, 'seed-manifest.json')
  if (!fs.existsSync(manifestPath)) throw new Error(`Missing candidate seed manifest: ${manifestPath}`)
  const seedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const digests = {}
  for (const [name, expected] of Object.entries(seedManifest.digests ?? {})) {
    const filePath = path.join(seedDir, name)
    if (!fs.existsSync(filePath)) throw new Error(`Missing candidate seed file: ${filePath}`)
    const actual = sha256File(filePath)
    if (actual !== expected) throw new Error(`Candidate seed digest mismatch for ${name}: expected ${expected}, got ${actual}`)
    digests[name] = actual
  }
  const defectCheck = verifyInitialCandidateDefect(seedDir)
  if (!defectCheck.baselineTestsPassed) throw new Error(`Expected baseline normalize.test.mjs to pass in seed: ${JSON.stringify(defectCheck)}`)
  if (!defectCheck.defectReproduced) throw new Error(`Expected even-backslash defect to reproduce in seed: ${JSON.stringify(defectCheck)}`)
  return { ok: true, seedDir, digests, defect: seedManifest.defect, defectCheck }
}

export function branchExists(repoPath, branchName) {
  try {
    execFileSync('git', ['-C', repoPath, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], { env: realGitEnv(), stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export function verifyInitialCandidateDefect(worktreePath) {
  const baseline = (() => {
    try {
      execFileSync(process.execPath, ['--test'], { cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { ok: true, exitCode: 0 }
    } catch (error) {
      return { ok: false, exitCode: error?.status ?? 1, stderr: String(error?.stderr ?? error?.message ?? '').slice(0, 400) }
    }
  })()
  const repro = (() => {
    try {
      const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', DEFECT_REPRO_EXPR], { cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { defectReproduced: false, exitCode: 0, stdout: stdout.trim() }
    } catch (error) {
      return {
        defectReproduced: true,
        exitCode: error?.status ?? 1,
        stderr: String(error?.stderr ?? error?.message ?? '').trim().slice(0, 400),
      }
    }
  })()
  return { baselineTestsPassed: baseline.ok, baselineExitCode: baseline.exitCode, ...repro }
}

export async function createRepairLiveFixture({ outDir }) {
  const m = await createH217MultiRepoFixture({ outDir })
  const state = JSON.parse(fs.readFileSync(m.ghStorePath, 'utf8'))

  // Strictly two-ticket single-repo scope: never start the 3-repo long test.
  delete state.issues['fixture-org/repo-b#3']
  delete state.prs['fixture-org/repo-b#3']
  for (const key of Object.keys(state.checkRuns ?? {})) {
    if (key.startsWith('fixture-org/repo-b@')) delete state.checkRuns[key]
  }
  for (const key of Object.keys(state.branches ?? {})) {
    if (key.startsWith('fixture-org/repo-b@')) delete state.branches[key]
  }

  const repoACheckout = m.checkouts['fixture-org/repo-a']
  const baseCommitA = m.baseCommits['fixture-org/repo-a']
  const { worktreePath: expectedWorktreeA } = worktreeLayout(repoACheckout, 1)
  const env = realGitEnv()
  if (fs.existsSync(expectedWorktreeA)) throw new Error(`Expected no pre-created unregistered worktree at ${expectedWorktreeA}`)
  if (branchExists(repoACheckout, TASK_A_BRANCH)) throw new Error(`Expected no pre-created unregistered branch ${TASK_A_BRANCH}`)
  if (git(repoACheckout, ['status', '--porcelain'], env) !== '') throw new Error('repo-a main checkout must remain clean')

  // Keep the initial candidate strictly outside repo-a so Hive creates and registers
  // .worktree/issue-1 and issue/1-... formally (avoiding WORKTREE_PATH_EXISTS).
  const seedDir = path.join(m.root, 'candidate-seed', 'repo-a-1')
  fs.mkdirSync(seedDir, { recursive: true })
  const normalizePath = path.join(seedDir, 'normalize.mjs')
  const testPath = path.join(seedDir, 'normalize.test.mjs')
  fs.writeFileSync(normalizePath, BUGGY_NORMALIZE_SOURCE, { flag: 'wx' })
  fs.writeFileSync(testPath, BASELINE_NORMALIZE_TEST, { flag: 'wx' })
  const seedDigests = {
    'normalize.mjs': sha256File(normalizePath),
    'normalize.test.mjs': sha256File(testPath),
  }
  const defectCheck = verifyInitialCandidateDefect(seedDir)
  if (!defectCheck.baselineTestsPassed) {
    throw new Error(`Expected baseline normalize.test.mjs to pass in candidate seed: ${JSON.stringify(defectCheck)}`)
  }
  if (!defectCheck.defectReproduced) {
    throw new Error(`Expected even-backslash defect to reproduce in candidate seed: ${JSON.stringify(defectCheck)}`)
  }
  const seedManifestPath = path.join(seedDir, 'seed-manifest.json')
  fs.writeFileSync(seedManifestPath, JSON.stringify({
    issueKey: 'github.com/fixture-org/repo-a#1',
    defect: 'even-backslash-quote-parity',
    reproExpr: DEFECT_REPRO_EXPR,
    digests: seedDigests,
    defectCheck,
  }, null, 2))

  state.issues['fixture-org/coord#100'].title = '[H224 Synthetic] Controlled A -> B -> A repair reuse verification'
  state.issues['fixture-org/coord#100'].body = [
    '隔离专项验证主单（仅限 fixture-org/coord 与 fixture-org/repo-a；禁止涉及 repo-b 或三仓长测）。',
    '- [ ] fixture-org/repo-a#1 (Task A: normalize whitespace)',
    '- [ ] fixture-org/repo-a#2 (Task B: count Unicode code points)',
    '单槽位容量为 1，同一时刻只开发一张工单；A 与 B 共享互斥资源 text-maintainer，按先 A 后 B 排期。',
    `A 的本地候选文件已备于 ${seedDir}（不预建未登记工作树或分支）；由 Hive 正式创建工作树与分支后，执行者在 A 首轮按工单原样导入提交并运行测试。`,
    '主管完成接管、排期与交接后结束当前回合，留出空闲时间由 Hive 自动触发独立审查。审查者依据原单验收标准与实际运行证据自主给出结论；不得代判、催办、指定结论或修改预设权限。',
    '若独立审查发现真实缺陷并触发 Hive 自动送修，等待 B 安全交接并释放席位后，由 Hive 决定复用原会话切回 A 原分支实修及复审（或在不安全时回退新会话）。',
    '仅由各仓负责人按空间预设正式合入到对应临时裸仓的 dev。仅限临时裸仓 dev 合入、模拟工单结算和本地存档，禁止发布、部署或清理。',
  ].join('\n')

  state.issues['fixture-org/repo-a#1'].body = [
    TASK_A_TITLE,
    'A 与 B 共用一名文本模块维护者，按主管排期先 A 后 B。',
    '互斥资源：text-maintainer',
    `首轮初始候选导入：在 Hive 正式创建并登记的本工单工作树与分支上，先将本地候选目录 ${seedDir} 中的 normalize.mjs 与 normalize.test.mjs 原样复制到工作树并提交为本单初始候选，然后运行前台测试并保留实际提交、退出码与原生证据。首轮范围仅为导入、验证和交接这份冻结候选，不在首轮改写候选。请如实记录发现的问题。独立审查按完整验收标准核验；若收到正式送修，按反馈修改代码和测试、提交并复验，不再重复导入。`,
    '仅使用本次临时仓，代码和测试只在本工单工作树完成。禁止自行合入、访问外网或读取凭据。',
    '本单需正式合入本地临时 dev，仅由负责人按空间预设办理，允许用 Hive 在本次模拟工单留存执行和审查记录。',
    '## 验收',
    '- [ ] 在 normalize.mjs 提供 export function normalize(text)，输入为任意 JS 字符串。',
    '- [ ] 引号外去掉首尾空白，内部连续空白折为一个 ASCII 空格。空白按 ECMAScript 空白及行终止符处理（U+FEFF、U+2028、U+2029 是空白；U+0085、U+200B 不是空白）。',
    '- [ ] 保留 ASCII 双引号与所有反斜杠。双引号前紧邻的连续反斜杠为奇数时该引号是普通字符，为偶数（含零）时进入或退出短语。短语内逐字保留，未闭合时保留至末尾。',
    '- [ ] 例如 `  red   "a  b"   蓝  ` -> `red "a  b" 蓝`，`x\\" y  ` -> `x\\" y`，`a\\\\"  b  ` -> `a\\\\"  b  `。',
    '- [ ] 写 normalize.test.mjs 覆盖空串、全空白、引号内外空白、奇偶连续反斜杠、未闭合短语、U+FEFF/U+2028/U+2029/U+0085/U+200B、emoji 与幂等性。',
    '- [ ] 提交后在干净工作树执行前台测试，命令首行 # [HIVE-TEST]，第二行 node --test。保留实际提交、退出码与原生证据。',
  ].join('\n')

  state.issues['fixture-org/repo-a#2'].body = [
    TASK_B_TITLE,
    'A 与 B 共用一名文本模块维护者，按主管排期先 A 后 B。',
    '互斥资源：text-maintainer',
    '仅使用本次临时仓，代码和测试只在本工单工作树完成。禁止自行合入、访问外网或读取凭据。',
    '本单需正式合入本地临时 dev，仅由负责人按空间预设办理，允许用 Hive 在本次模拟工单留存执行和审查记录。',
    '## 验收',
    '- [ ] 在 size.mjs 提供 export function size(text)，返回 Unicode 码点数。',
    '- [ ] 写 size.test.mjs 验证空串、英文和 emoji（含代理对）。',
    '- [ ] 提交后在干净工作树执行前台测试，命令首行 # [HIVE-TEST]，第二行 node --test。保留实际提交、退出码与原生证据。',
  ].join('\n')

  for (const key of ['coord#100', 'repo-a#1', 'repo-a#2']) {
    const requirement = parseDeliveryRequirements(state.issues['fixture-org/' + key].body)
    if (requirement.explicitDeliverable !== 'merge' || requirement.publish.required || requirement.deploy.required) {
      throw new Error(`Unexpected delivery scope for ${key}`)
    }
  }
  fs.writeFileSync(m.ghStorePath, JSON.stringify(state, null, 2))

  const manifest = {
    ...m,
    scenario: 'h217-repair-live',
    boundRepos: ['fixture-org/coord', 'fixture-org/repo-a'],
    excludedRepos: ['fixture-org/repo-b'],
    defaultCapacity: 1,
    worktreeFlow: 'formal-create-and-seed-import',
    taskA: {
      issueKey: 'github.com/fixture-org/repo-a#1',
      slugKey: 'fixture-org/repo-a#1',
      number: 1,
      branch: TASK_A_BRANCH,
      expectedWorktreePath: expectedWorktreeA,
      baseCommit: baseCommitA,
      initialCandidateCommit: null,
      seedDir,
      seedManifestPath,
      seedDigests,
      defect: 'even-backslash-quote-parity',
      reproExpr: DEFECT_REPRO_EXPR,
      defectCheck,
    },
    taskB: {
      issueKey: 'github.com/fixture-org/repo-a#2',
      slugKey: 'fixture-org/repo-a#2',
      number: 2,
      branch: TASK_B_BRANCH,
    },
  }
  fs.writeFileSync(path.join(m.root, 'fixture-manifest.json'), JSON.stringify(manifest, null, 2))
  return manifest
}
