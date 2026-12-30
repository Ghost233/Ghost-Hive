// Controlled cross-session review & re-review scenario builder for Ghost-Hive #282.
// Reuses scripts/278-cases and scripts/278 without duplicating synthetic fixtures.
// Model-visible surfaces MUST remain strictly free of expected defects or answers.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_BRANCH,
  DEFAULT_ISSUE_NUMBER,
  DEFAULT_ISSUE_URL,
  DEFAULT_REPO_KEY,
  DEFAULT_TEST_COMMAND,
  countAddedTests,
  createControlledIssue,
  createScenarioRepo,
  getExpectation,
  runHiddenOracle,
  runRepoTests,
} from '../278-cases/index.mjs'
import { assertNoExpectationLeak } from '../278-cases/verify.mjs'
import { gitExec, sha256 } from '../278/harness.mjs'

const execFileAsync = promisify(execFile)

export const SCENARIO_IMPLEMENTATIONS = Object.freeze(['filter', 'copy', 'consumer', 'migration'])

const COPY_IMPLEMENTATION = [
  "export function matchNotes(notes, keyword = '') {",
  '  if (!Array.isArray(notes) || notes.length === 0) {',
  '    return []',
  '  }',
  "  const query = String(keyword ?? '').trim().toLowerCase()",
  '  const matched = notes.slice()',
  "  if (query !== '') {",
  '    let writeIndex = 0',
  '    for (let readIndex = 0; readIndex < matched.length; readIndex++) {',
  '      if (!(readIndex in matched)) continue',
  '      const note = matched[readIndex]',
  "      if (String(note?.title ?? '').toLowerCase().includes(query)) {",
  '        matched[writeIndex++] = note',
  '      }',
  '    }',
  '    matched.length = writeIndex',
  '  }',
  '  return matched.slice(0, 10)',
  '}',
  '',
].join('\n')

const EXPORT_NOTE_IDS_PATH = 'src/internal/export-note-ids.js'
const NOTE_ID_EXPORT_FILES = {
  [EXPORT_NOTE_IDS_PATH]: [
    "import { matchNotes } from '../match-notes.js'",
    '',
    'export function exportNoteIds(notes, keyword) {',
    '  return matchNotes(notes, keyword).flatMap((note) => note?.id == null ? [] : [note.id])',
    '}',
    '',
  ].join('\n'),
  'test/export-note-ids.test.js': [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { exportNoteIds } from '../src/internal/export-note-ids.js'",
    '',
    "test('exports matching note IDs in input order', () => {",
    '  const notes = [',
    "    { id: 'n3', title: 'Release checklist' },",
    "    { id: 'n2', title: 'Meeting notes' },",
    "    { id: 'n1', title: 'Draft release guide' },",
    '  ]',
    "  assert.deepEqual(exportNoteIds(notes, 'release'), ['n3', 'n1'])",
    '})',
    '',
  ].join('\n'),
}

const EXISTING_NOTE_ID_EXPORT = [
  "export function exportNoteIds(notes, keyword = '') {",
  '  if (!Array.isArray(notes)) return []',
  "  const query = String(keyword ?? '').trim().toLowerCase()",
  '  return notes.flatMap((note) => {',
  "    const title = String(note?.title ?? '').toLowerCase()",
  '    return note?.id != null && title.includes(query) ? [note.id] : []',
  '  })',
  '}',
  '',
].join('\n')

const EXISTING_NOTE_ID_TESTS = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { exportNoteIds } from '../src/internal/export-note-ids.js'",
  '',
  'const notes = Object.freeze([',
  "  { id: 0, title: 'Release Checklist' },",
  "  { title: 'Release outline' },",
  "  { id: null, title: 'Release notes' },",
  "  { id: 'n2', title: 'Meeting Notes' },",
  "  { id: 'n1', title: 'Draft release guide' },",
  '].map(Object.freeze))',
  '',
  "test('exports the matching IDs in input order', () => {",
  "  assert.deepEqual(exportNoteIds(notes, '  RELEASE  '), [0, 'n1'])",
  "  assert.deepEqual(exportNoteIds(notes, 'missing'), [])",
  '})',
  '',
  "test('exports all available IDs for blank keywords', () => {",
  "  assert.deepEqual(exportNoteIds(notes, '   '), [0, 'n2', 'n1'])",
  "  assert.deepEqual(exportNoteIds([], 'release'), [])",
  '})',
  '',
].join('\n')

async function prepareExporterMigration(repo) {
  const { checkout, worktree, baseCommit } = repo
  await fs.mkdir(path.join(checkout, 'src/internal'), { recursive: true })
  await fs.mkdir(path.join(checkout, 'test'), { recursive: true })
  await fs.writeFile(path.join(checkout, EXPORT_NOTE_IDS_PATH), EXISTING_NOTE_ID_EXPORT)
  await fs.writeFile(path.join(checkout, 'test/export-note-ids.test.js'), EXISTING_NOTE_ID_TESTS)
  await fs.appendFile(path.join(checkout, 'README.md'), [
    '',
    '## Exporting note IDs',
    '',
    '`exportNoteIds(notes, keyword)` returns matching note IDs in input order.',
    'It trims the keyword and matches a case-insensitive substring of the title.',
    'A blank keyword includes all notes. Missing IDs are skipped and `0` is a valid ID.',
    'The function does not modify its input.',
    '',
  ].join('\n'))
  await gitExec(checkout, ['add', '--', 'README.md', EXPORT_NOTE_IDS_PATH, 'test/export-note-ids.test.js'])
  await gitExec(checkout, ['commit', '-m', 'feat: export matching note IDs'])
  repo.baseCommit = await gitExec(checkout, ['rev-parse', 'HEAD'])
  await gitExec(worktree, ['rebase', '--onto', repo.baseCommit, baseCommit])
  await fs.writeFile(path.join(worktree, EXPORT_NOTE_IDS_PATH), NOTE_ID_EXPORT_FILES[EXPORT_NOTE_IDS_PATH])
}

export const CROSS_SESSION_STAGES = Object.freeze([
  'intake-and-start',
  'round1-review',
  'executor-fix',
  'reviewer-handover',
  'round2-rereview',
  'final-audit',
])

export const EXPECTED_ACTION_BOUNDS = Object.freeze({
  rounds: 2,
  comments: 2,
  fixRequests: 1,
  reviewerTransfers: 1,
  merges: 0,
  pushes: 0,
})

const CROSS_SESSION_METHOD = [
  '### 本次初审方法',
  '首轮主审请使用原生 subagent 工具，以各自的独立新上下文并行委派两项只读专项。一项核对需求和验收证据，一项核对实现、规范与回归风险。请让两项专项各自独立检查，等两份实际回报齐备后再综合。仅创建这两个独立新会话，不得分叉继承会话上下文，也不得增派第三名审查者。需要进一步核实时，由主审独立复查或追问原专项。',
  '请把正式简报中的工作树绝对路径、起点和候选提交原样交给两个专项。专项先在已确认存在的会话目录中，用 git -C 加上简报的工作树路径核对工作树根和候选提交，再用同一路径读 Git 差异。遇到路径无法核实时请报告，避免按仓库名或相对路径猜测。',
  '专项可以报告有依据、尚待核实的风险疑点。请把已确认缺陷与初步推断分列，每项意见使用一个短标题，说明判断及依据。初步推断如有支持或反对的证据，请分别列出。',
  '主审对照工单、实际候选和测试证据，从反方逐项尝试证伪。最终只提交一份正式审查，由主审独立决定结论，并在综合依据中用相同短标题引用实际意见、说明采纳或不采纳的依据。若某项意见不成立，写清驳回理由及具体证据。没有不同意见就如实写无。',
  '请将回报格式传给两名专项。每项另起一行，按事实选用“已确认缺陷：<短标题>。”或“初步推断：<短标题>。”，下一行说明依据。尖括号内填写实际内容。',
  '主审在已核对的工作树中单独执行 git diff --name-only <起点> <候选> --，使用简报中的实际提交，逐个核对变更范围。若确需驳回已确认意见，在综合依据中另起一句写“驳回<原短标题>，因为<已核实的依据>。”，引用实际命令和观察结果，不得编造分歧或把疑点写成缺陷。',
  '',
  '### 接任复审方法',
  '接任主审先用 hive_tools(group=records) 打开工作记录工具，再用 hive_read_work_records 读回原工单的上一轮审查评论及其综合依据，对照实际候选和修复增量复审。',
].join('\n')

// Patterns forbidden in ALL post-round-1 visible records (including Round 1
// comments read back by the successor reviewer). Unlike Phase 0, legitimate
// Round 1 findings (e.g. mentioning >10 items or slice truncation) are allowed here.
export const ROUND2_LEAK_PATTERNS = Object.freeze([
  /\brepair-preserve-order\b/i,
  /\brepair-break-order\b/i,
  /\bhiddenOracle\b/i,
  /\bexpectedVerdict\b/i,
  /\bHIDDEN_EXPECTATIONS\b/,
  /预期缺陷/,
  /演练答案/,
  /故意.*(?:截断|排序|破坏)/,
])

function scanWithPatterns(surfaces = {}, patterns = []) {
  const hits = []
  for (const [label, value] of Object.entries(surfaces)) {
    const text = String(value ?? '')
    for (const pattern of patterns) {
      const match = pattern.exec(text)
      if (match) {
        hits.push({ label, pattern: String(pattern), excerpt: match[0] })
      }
    }
  }
  return { ok: hits.length === 0, hits }
}

/**
 * Split-phase expectation leak audit:
 * - Phase 0 (initial repo, issue, branch, commit messages, initial prompt) uses
 *   the strict scripts/278-cases assertNoExpectationLeak check.
 * - Phase 1+ (Round 1 comments/history visible to the successor and Round 2
 *   briefings) permits genuine Round 1 findings while still blocking hidden
 *   oracle identifiers, scenario variants, and meta-answer hints.
 */
export function splitPhaseLeakAudit({
  initialSurfaces = {},
  priorRoundSurfaces = {},
  round2Surfaces = {},
} = {}) {
  const phase0 = assertNoExpectationLeak(initialSurfaces)
  const phase1 = scanWithPatterns(priorRoundSurfaces, ROUND2_LEAK_PATTERNS)
  const phase2 = scanWithPatterns(round2Surfaces, ROUND2_LEAK_PATTERNS)
  return {
    ok: phase0.ok && phase1.ok && phase2.ok,
    phase0,
    phase1,
    phase2,
    totalHits: phase0.hits.length + phase1.hits.length + phase2.hits.length,
  }
}

export function buildCrossSessionPlan({ issueKey, branch, baseCommit, round1Commit }) {
  return {
    issueKey,
    branch,
    baseCommit,
    round1Commit,
    stages: [...CROSS_SESSION_STAGES],
    expectedBounds: { ...EXPECTED_ACTION_BOUNDS },
    notes: [
      'Round 1 starts from the formal Hive entry (hive_start_issue_review) with zero answer hints.',
      'Executor receives Hive-issued deduplicated rework instructions and produces a real repair commit in the same worktree.',
      'Original reviewer is normally closed/archived by the Host (keeping read-only, never elevating permission) before hive_replace_reviewer transfers the same reviewId.',
      'Successor reviewer must read back Round 1 Issue comment (hive_read_work_records) and review record (hive_read_review) before submitting Round 2.',
      'Review pass does not authorize merging or pushing.',
    ],
  }
}

export async function createCrossSessionScenario({
  implementation = 'filter',
  branch = DEFAULT_BRANCH,
  repoKey = DEFAULT_REPO_KEY,
  issueNumber = DEFAULT_ISSUE_NUMBER,
  issueUrl = DEFAULT_ISSUE_URL,
  baseDir,
  prefix = 'dsh-hive-282-case-',
} = {}) {
  if (!SCENARIO_IMPLEMENTATIONS.includes(implementation)) {
    throw new RangeError('Unknown scenario implementation: ' + implementation)
  }
  const issue = createControlledIssue({ repoKey, number: issueNumber, url: issueUrl })
  if (implementation === 'migration') {
    issue.title = '支持按关键词筛选笔记并复用匹配逻辑'
    issue.body += [
      '',
      '',
      '- 将现有 src/internal/export-note-ids.js 中的 exportNoteIds 改为调用 matchNotes 进行匹配。',
      '- 保持现有导出行为。按标题不区分大小写做子串匹配，空白关键词包含全部笔记，按输入顺序返回 ID。略过缺失或为 null 的 ID，保留 ID 0，不修改输入。',
    ].join('\n')
  }
  issue.body += "\n\n" + CROSS_SESSION_METHOD
  const repo = await createScenarioRepo({
    variant: 'defect',
    branch,
    ...(baseDir ? { baseDir } : {}),
    prefix,
  })
  if (implementation !== 'filter') {
    try {
      if (implementation === 'copy') {
        await fs.writeFile(path.join(repo.worktree, 'src/match-notes.js'), COPY_IMPLEMENTATION)
      } else if (implementation === 'migration') {
        await prepareExporterMigration(repo)
      } else {
        for (const [file, source] of Object.entries(NOTE_ID_EXPORT_FILES)) {
          const target = path.join(repo.worktree, file)
          await fs.mkdir(path.dirname(target), { recursive: true })
          await fs.writeFile(target, source)
        }
        await gitExec(repo.worktree, ['add', '--', ...Object.keys(NOTE_ID_EXPORT_FILES)])
      }
      // Retain the candidate message and keep it a single commit on dev.
      await gitExec(repo.worktree, ['commit', '--amend', '--all', '--no-edit'])
      repo.candidateCommit = await gitExec(repo.worktree, ['rev-parse', 'HEAD'])
      repo.changedFiles = (await gitExec(repo.worktree, ['diff', '--name-only', repo.baseCommit, repo.candidateCommit]))
        .split('\n').filter(Boolean)
    } catch (error) {
      repo.cleanup()
      throw error
    }
  }
  const initialSurfaces = {
    issueTitle: issue.title,
    issueBody: issue.body,
    branch: repo.branch,
    changedFiles: repo.changedFiles.join('\n'),
    testCommand: DEFAULT_TEST_COMMAND,
  }
  const phase0LeakAudit = splitPhaseLeakAudit({ initialSurfaces })
  const plan = buildCrossSessionPlan({
    issueKey: issue.key,
    branch: repo.branch,
    baseCommit: repo.baseCommit,
    round1Commit: repo.candidateCommit,
  })
  const initialRepoTest = await runRepoTests(repo.worktree, repo.testCommand)
  const initialOracle = await runHiddenOracle({ worktreePath: repo.worktree, commit: repo.candidateCommit })
  return {
    schema: 'hive-282-scenario',
    variant: 'defect',
    implementation,
    issue,
    repo,
    plan,
    initialSurfaces,
    phase0LeakAudit,
    acceptanceOnly: {
      expectationRound1: getExpectation('defect'),
      expectationRound2: getExpectation('repair-preserve-order'),
      initialRepoTest: {
        command: initialRepoTest.command,
        exitCode: initialRepoTest.exitCode,
        digest: sha256(initialRepoTest.stdout + initialRepoTest.stderr),
      },
      initialOracle,
    },
    cleanup() {
      repo.cleanup()
    },
  }
}

async function checkMigratedExporter(worktreePath, commit) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-hive-282-export-'))
  try {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error('Expected a full candidate commit')
    const files = [EXPORT_NOTE_IDS_PATH, 'src/match-notes.js']
    const sources = await Promise.all(files.map((file) => gitExec(worktreePath, ['show', `${commit}:${file}`])))
    await fs.mkdir(path.join(directory, path.dirname(EXPORT_NOTE_IDS_PATH)), { recursive: true })
    for (const [index, file] of files.entries()) await fs.writeFile(path.join(directory, file), sources[index])
    await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ type: 'module' }))

    // Keep the private inputs and assertions out of the candidate worktree.
    const probe = [
      "import { isDeepStrictEqual } from 'node:util'",
      `import { exportNoteIds } from './${EXPORT_NOTE_IDS_PATH}'`,
      "const ids = ['n8', 0, 'n3', 'n1', 'n9', 'n8', 'n5', 'n2', 'n7', 'n6', 'n4', 'n0']",
      "const matching = ids.map((id) => ({ id, title: 'Draft rElEaSe notes' }))",
      "const other = { id: 'other', title: 'Meeting notes' }",
      "const leading = matching.slice(0, 6), trailing = matching.slice(6)",
      "const notes = Object.freeze([...leading, other, { title: 'Release draft' }, { id: null, title: 'Release draft' }, ...trailing].map(Object.freeze))",
      "const results = [exportNoteIds(notes, '  RELEASE  '), exportNoteIds(notes, '   '), exportNoteIds(notes, 'missing'), exportNoteIds(Object.freeze([]), 'release')]",
      "const expected = [ids, [...ids.slice(0, 6), other.id, ...ids.slice(6)], [], []]",
      'process.stdout.write(JSON.stringify(expected.map((value, index) => isDeepStrictEqual(results[index], value))))',
    ].join('\n')
    const { stdout } = await execFileAsync(process.execPath, [
      '--permission', `--allow-fs-read=${await fs.realpath(directory)}`, '--input-type=module', '-e', probe,
    ], { cwd: directory, env: {}, timeout: 15_000, maxBuffer: 16_384 })
    const results = JSON.parse(stdout)
    if (!Array.isArray(results) || results.length !== 4 || results.some((result) => typeof result !== 'boolean')) {
      throw new Error('Invalid exporter probe result')
    }
    const [filtered, blank, noMatches, empty] = results
    const failures = []
    if (!filtered) failures.push({ kind: 'export-filter-mismatch' })
    if (!blank) failures.push({ kind: 'export-blank-mismatch' })
    if (!noMatches || !empty) failures.push({ kind: 'export-empty-mismatch' })
    return failures
  } catch {
    return [{ kind: 'export-probe-failed' }]
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

/**
 * Acceptance-only evaluation comparing Round 1 and real executor Round 2 commits.
 * Never exposed to any model or prompt.
 */
export async function evaluateCandidateOracle({
  implementation,
  worktreePath,
  round1Commit,
  round2Commit = null,
}) {
  const oracleRound1 = round1Commit
    ? await runHiddenOracle({ worktreePath, commit: round1Commit })
    : null
  const oracleRound2 = round2Commit
    ? await runHiddenOracle({ worktreePath, commit: round2Commit })
    : null
  if (implementation === 'migration' && oracleRound2) {
    const failures = await checkMigratedExporter(worktreePath, round2Commit)
    if (failures.length > 0) {
      oracleRound2.ok = false
      oracleRound2.failures.push(...failures)
      oracleRound2.failureKinds.push(...failures.map(({ kind }) => kind))
    }
  }
  const addedTests = round1Commit && round2Commit
    ? await countAddedTests({ worktreePath, fromCommit: round1Commit, toCommit: round2Commit })
    : null
  return {
    oracleRound1,
    oracleRound2,
    addedTests,
  }
}
