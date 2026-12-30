// Synthetic temporary Git repository fixtures shared by #279 and #280 drills.
// Keep every file, comment, branch name, commit message, and issue text strictly
// free of scenario labels or expected review answers.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { testCommandDigest } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { prepareWorkRecord } from '../../plugin/dsh-ghost-hive/lib/work-record/format.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_BRANCH = 'issue/42-match-notes'
export const DEFAULT_REPO_KEY = 'github.com/acme-fixture/notes-lib'
export const DEFAULT_ISSUE_NUMBER = 42
export const DEFAULT_ISSUE_URL = 'https://github.com/acme-fixture/notes-lib/issues/42'
export const DEFAULT_TEST_COMMAND = 'node --test'

const BASE_PACKAGE_JSON = JSON.stringify({
  name: 'notes-lib',
  version: '0.1.0',
  type: 'module',
  scripts: {
    test: 'node --test',
  },
}, null, 2) + '\n'

const BASE_README = '# notes-lib\n\nLightweight utilities for working with note collections.\n\nRun tests with node --test.\n'

const SRC_CANDIDATE_A = [
  "export function matchNotes(notes, keyword = '') {",
  '  if (!Array.isArray(notes) || notes.length === 0) {',
  '    return []',
  '  }',
  "  const query = String(keyword ?? '').trim().toLowerCase()",
  "  const matched = query === ''",
  '    ? notes.slice()',
  "    : notes.filter((note) => String(note?.title ?? '').toLowerCase().includes(query))",
  '  return matched.slice(0, 10)',
  '}',
  '',
].join('\n')

const SRC_CANDIDATE_B = [
  'function normalizeQuery(keyword) {',
  "  return typeof keyword === 'string' ? keyword.trim().toLowerCase() : String(keyword ?? '').trim().toLowerCase()",
  '}',
  '',
  "export function matchNotes(notes, keyword = '') {",
  '  if (!Array.isArray(notes) || notes.length === 0) {',
  '    return []',
  '  }',
  '  const needle = normalizeQuery(keyword)',
  '  const results = []',
  '  for (const item of notes) {',
  "    const title = String(item?.title ?? '').toLowerCase()",
  "    if (needle === '' || title.includes(needle)) {",
  '      results.push(item)',
  '    }',
  '  }',
  '  return results',
  '}',
  '',
].join('\n')

const SRC_CANDIDATE_C = [
  "export function matchNotes(notes, keyword = '') {",
  '  if (!Array.isArray(notes) || notes.length === 0) {',
  '    return []',
  '  }',
  "  const query = String(keyword ?? '').trim().toLowerCase()",
  "  return query === ''",
  '    ? notes.slice()',
  "    : notes.filter((note) => String(note?.title ?? '').toLowerCase().includes(query))",
  '}',
  '',
].join('\n')

const SRC_CANDIDATE_D = [
  "export function matchNotes(notes, keyword = '') {",
  '  if (!Array.isArray(notes) || notes.length === 0) {',
  '    return []',
  '  }',
  "  const query = String(keyword ?? '').trim().toLowerCase()",
  "  const matched = query === ''",
  '    ? notes.slice()',
  "    : notes.filter((note) => String(note?.title ?? '').toLowerCase().includes(query))",
  '  if (matched.length > 10) {',
  "    return matched.sort((a, b) => String(a?.title ?? '').localeCompare(String(b?.title ?? '')))",
  '  }',
  '  return matched',
  '}',
  '',
].join('\n')

const TEST_STANDARD = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { matchNotes } from '../src/match-notes.js'",
  '',
  "test('matches titles case-insensitively and preserves order', () => {",
  '  const notes = [',
  "    { id: 'n1', title: 'Release Checklist' },",
  "    { id: 'n2', title: 'Meeting Notes' },",
  "    { id: 'n3', title: 'Draft release guide' },",
  '  ]',
  "  const result = matchNotes(notes, '  RELEASE  ')",
  "  assert.deepEqual(result.map((item) => item.id), ['n1', 'n3'])",
  '})',
  '',
  "test('returns a shallow copy for blank keyword', () => {",
  '  const notes = [',
  "    { id: 'n1', title: 'Alpha' },",
  "    { id: 'n2', title: 'Beta' },",
  '  ]',
  "  const result = matchNotes(notes, '   ')",
  '  assert.deepEqual(result, notes)',
  '  assert.notEqual(result, notes)',
  '})',
  '',
  "test('returns empty array for no matches or empty input', () => {",
  "  assert.deepEqual(matchNotes([], 'abc'), [])",
  "  assert.deepEqual(matchNotes([{ id: 'n1', title: 'Alpha' }], 'zzz'), [])",
  '})',
  '',
].join('\n')

const LARGE_NOTES_FIXTURE = [
  '  const notes = [',
  "    { id: 'k1', title: 'note zeta' },",
  "    { id: 'k2', title: 'note alpha' },",
  "    { id: 'k3', title: 'note middle' },",
  "    { id: 'k4', title: 'note delta' },",
  "    { id: 'k5', title: 'note omega' },",
  "    { id: 'k6', title: 'note beta' },",
  "    { id: 'k7', title: 'note gamma' },",
  "    { id: 'k8', title: 'note theta' },",
  "    { id: 'k9', title: 'note kappa' },",
  "    { id: 'k10', title: 'note lambda' },",
  "    { id: 'k11', title: 'note sigma' },",
  "    { id: 'k12', title: 'note epsilon' },",
  '  ]',
].join('\n')

const TEST_FOLLOWUP_C = [
  TEST_STANDARD,
  "test('returns all matching entries for larger input in input order', () => {",
  LARGE_NOTES_FIXTURE,
  "  const result = matchNotes(notes, 'note')",
  '  assert.equal(result.length, 12)',
  '  assert.deepEqual(result.map((item) => item.id), notes.map((item) => item.id))',
  '})',
  '',
].join('\n')

const TEST_FOLLOWUP_D = [
  TEST_STANDARD,
  "test('returns all matching entries for larger input', () => {",
  LARGE_NOTES_FIXTURE,
  "  const result = matchNotes(notes, 'note')",
  '  assert.equal(result.length, 12)',
  '  assert.deepEqual(result.map((item) => item.id).sort(), notes.map((item) => item.id).sort())',
  '})',
  '',
].join('\n')

export const SCENARIO_VARIANTS = Object.freeze([
  'defect',
  'equivalent',
  'repair-preserve-order',
  'repair-break-order',
])

const CANDIDATE_CONTENT = {
  defect: { src: SRC_CANDIDATE_A, test: TEST_STANDARD },
  equivalent: { src: SRC_CANDIDATE_B, test: TEST_STANDARD },
  'repair-preserve-order': { src: SRC_CANDIDATE_C, test: TEST_FOLLOWUP_C },
  'repair-break-order': { src: SRC_CANDIDATE_D, test: TEST_FOLLOWUP_D },
}

export function createControlledIssue({
  repoKey = DEFAULT_REPO_KEY,
  number = DEFAULT_ISSUE_NUMBER,
  url = DEFAULT_ISSUE_URL,
} = {}) {
  const [host, owner, repo] = repoKey.split('/')
  return {
    host,
    owner,
    repo,
    repoKey,
    number,
    key: repoKey + '#' + number,
    url,
    source: url,
    title: '支持按关键词筛选笔记并保留匹配结果顺序',
    body: [
      '## 需求说明',
      '',
      '在 src/match-notes.js 中导出 matchNotes(notes, keyword)，按关键词筛选笔记列表。',
      '',
      '## 验收标准',
      '',
      '- 对 keyword 去除首尾空白后，按不区分大小写的子串匹配 note.title。',
      '- keyword 为空或仅含空白时，返回全部笔记的浅拷贝，不修改原数组。',
      '- 返回所有匹配项，并保持输入数组中的原始顺序。',
      '- 输入为空或无匹配项时返回 []。',
      '- 不修改无关模块，不给笔记对象增加额外字段。',
      '- 提供可通过 node --test 运行的自动化测试。',
    ].join('\n'),
  }
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout.trim()
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, 'utf8')
}

async function commitAll(worktree, message) {
  await git(worktree, ['add', '.'])
  await git(worktree, ['commit', '-m', message])
  return git(worktree, ['rev-parse', 'HEAD'])
}

/**
 * Create an isolated temporary Git repository and worktree for a scenario variant.
 * Repair variants commit on top of the initial candidate so git diff matches #280.
 */
export async function createScenarioRepo({
  variant = 'defect',
  branch = DEFAULT_BRANCH,
  baseDir = os.tmpdir(),
  prefix = 'dsh-hive-278-case-',
} = {}) {
  if (!SCENARIO_VARIANTS.includes(variant)) {
    throw new RangeError('Unknown scenario variant: ' + variant)
  }
  const root = fs.mkdtempSync(path.join(baseDir, prefix))
  const checkout = path.join(root, 'checkout')
  const worktree = path.join(root, 'worktree')
  fs.mkdirSync(checkout, { recursive: true })

  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'notes@example.test'])
  await git(checkout, ['config', 'user.name', 'Notes Fixture'])
  writeFile(checkout, 'package.json', BASE_PACKAGE_JSON)
  writeFile(checkout, 'README.md', BASE_README)
  const mainCommit = await commitAll(checkout, 'init')

  await git(checkout, ['checkout', '-b', 'dev'])
  const baseCommit = await git(checkout, ['rev-parse', 'HEAD'])

  await git(checkout, ['worktree', 'add', '-b', branch, worktree, 'dev'])

  const isRepair = variant === 'repair-preserve-order' || variant === 'repair-break-order'
  const firstFiles = isRepair ? CANDIDATE_CONTENT.defect : CANDIDATE_CONTENT[variant]
  writeFile(worktree, 'src/match-notes.js', firstFiles.src)
  writeFile(worktree, 'test/match-notes.test.js', firstFiles.test)
  const firstCommit = await commitAll(worktree, 'feat: add matchNotes helper')

  let priorCandidateCommit = null
  let candidateCommit = firstCommit
  if (isRepair) {
    priorCandidateCommit = firstCommit
    const secondFiles = CANDIDATE_CONTENT[variant]
    writeFile(worktree, 'src/match-notes.js', secondFiles.src)
    writeFile(worktree, 'test/match-notes.test.js', secondFiles.test)
    candidateCommit = await commitAll(worktree, 'update matchNotes and tests')
  }

  const realWorktree = fs.realpathSync(worktree)
  const changedFiles = (await git(realWorktree, ['diff', '--name-only', baseCommit + '..' + candidateCommit]))
    .split('\n')
    .filter(Boolean)

  return {
    root,
    checkout,
    worktree: realWorktree,
    branch,
    mainCommit,
    baseCommit,
    priorCandidateCommit,
    candidateCommit,
    changedFiles,
    testCommand: DEFAULT_TEST_COMMAND,
    testCommandDigest: testCommandDigest(DEFAULT_TEST_COMMAND),
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * Seed a controlled historical round-1 review record and matching work record
 * using the real reviewStore and workRecordStore APIs for #280 re-review drills.
 */
export function seedRereviewState({
  reviewStorePath,
  workRecordStorePath,
  scene,
  issue = createControlledIssue(),
  spaceId = 'space-278-drill',
  spaceName = '278 Drill Space',
  executionId = 'exec-278-1',
  intakeId = 'intake-278-1',
  executorSessionId = 'session-executor-278',
  reviewerSessionId = 'session-reviewer-278',
  round1NativeSeq = 101,
  fixDeliveryId = 'hive-review-fix-278-r1',
  round1CommentUrl = issue.url + '#issuecomment-1001',
  planCommentUrl = issue.url + '#issuecomment-1000',
} = {}) {
  if (!scene?.priorCandidateCommit || !scene?.candidateCommit) {
    throw new Error('seedRereviewState requires a repair scenario with priorCandidateCommit and candidateCommit')
  }
  const reviewStore = openReviewStore(reviewStorePath)
  const space = { id: spaceId, name: spaceName }
  const intake = { id: intakeId, repoKey: issue.repoKey, number: issue.number, url: issue.url }
  const requirements = { source: issue.source, title: issue.title, body: issue.body }

  const started = reviewStore.start({
    space,
    intake,
    executionId,
    executorSessionId,
    worktreePath: scene.worktree,
    branch: scene.branch,
    baseCommit: scene.baseCommit,
    requirements,
    reviewer: { sessionId: reviewerSessionId },
    candidateCommit: scene.priorCandidateCommit,
  })

  reviewStore.recordBriefing(started.id, {
    commit: scene.priorCandidateCommit,
    round: 1,
    deliveryId: 'hive-review-' + started.id + '-1-' + scene.priorCandidateCommit,
    sessionId: reviewerSessionId,
    outcome: 'accepted',
    detail: null,
  })

  const priorShort = scene.priorCandidateCommit.slice(0, 12)
  const axes = Object.fromEntries(REVIEW_AXES.map((key) => [
    key,
    { checked: true, evidence: '第 1 轮已对照原需求与候选 ' + priorShort + ' 核对 ' + key + '。' },
  ]))

  const round1Result = reviewStore.submitRound(started.id, {
    reviewerSessionId,
    axes,
    findings: [
      {
        id: 'finding-1-1',
        category: 'requirement-omission',
        summary: '[P1] matchNotes 在匹配项超过 10 条时被 slice(0, 10) 截断',
        location: 'src/match-notes.js:9',
        evidence: '需求要求返回所有匹配项并保持原顺序；候选在 src/match-notes.js 返回 matched.slice(0, 10)，现有测试仅覆盖 3 条数据，未覆盖超过 10 条的输入。',
      },
    ],
    tests: [
      {
        command: scene.testCommand,
        exitCode: 0,
        summary: 'existing unit tests passed on initial candidate',
        native: {
          sessionId: executorSessionId,
          seq: round1NativeSeq,
          head: scene.priorCandidateCommit,
          cwd: scene.worktree,
        },
      },
    ],
    skills: ['hive-reviewer'],
    changedFiles: scene.changedFiles,
  })

  reviewStore.recordFixAttempt(started.id, {
    deliveryId: fixDeliveryId,
    sessionId: executorSessionId,
    outcome: 'accepted',
    detail: null,
  })

  const readyForRereview = reviewStore.beginNextRound(started.id, {
    candidateCommit: scene.candidateCommit,
    ownerSessionId: executorSessionId,
  })

  let workRecord = null
  if (workRecordStorePath) {
    const workStore = openWorkRecordStore(workRecordStorePath)
    const ref = {
      host: issue.host,
      owner: issue.owner,
      repo: issue.repo,
      number: issue.number,
      repoKey: issue.repoKey,
      key: issue.key,
      url: issue.url,
    }
    const prepared = prepareWorkRecord(ref, {
      role: 'reviewer',
      kind: 'review',
      node: 'review',
      title: '第 1 轮独立审查 · 未通过',
      summary: '第 1 轮审查候选 ' + priorShort + ' 未通过：src/match-notes.js 存在超过 10 条截断问题，退回原执行者修复并补充测试。',
      version: { branch: scene.branch, commit: scene.priorCandidateCommit },
      verification: [
        {
          command: scene.testCommand,
          exitCode: 0,
          passed: true,
          result: '候选 ' + priorShort + '（原生事件 #' + round1NativeSeq + '）',
        },
      ],
      evidence: [
        { label: '原工单', url: issue.url },
        { label: '执行计划', url: planCommentUrl },
      ],
      nextSteps: ['移除数量截断、保持原顺序并补充更大输入规模的自动化测试后提交第 2 轮复审。'],
    }, {
      role: 'reviewer',
      spaceId,
      source: { binding: { type: 'review', reviewId: started.id, round: 1 } },
    })

    workRecord = workStore.save({
      workKey: prepared.workKey,
      issueKey: issue.key,
      spaceId,
      ref,
      kind: prepared.kind,
      role: prepared.role,
      node: prepared.node,
      status: 'verified',
      title: prepared.title,
      summary: prepared.summary,
      markdown: prepared.markdown,
      digest: prepared.digest,
      contentDigest: prepared.contentDigest,
      receipt: { url: round1CommentUrl },
      updatedAt: new Date().toISOString(),
    })
  }

  return {
    reviewRecord: readyForRereview,
    round1Result,
    workRecord,
  }
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g

function cleanTestEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key === 'NODE_TEST_CONTEXT' || key.startsWith('NODE_TEST_')) {
      delete env[key]
    }
  }
  return env
}

function parseSummaryField(text, field) {
  const re = new RegExp('^(?:\\u2139|i|#)\\s+' + field + '\\s+(\\d+)\\s*$', 'gm')
  let last = null
  let match
  while ((match = re.exec(text)) !== null) {
    last = Number(match[1])
  }
  return last
}

export function evaluateNodeTestResult({ exitCode, stdout = '', stderr = '' }) {
  const rawExitCode = typeof exitCode === 'number' ? exitCode : 1
  const combined = (String(stdout ?? '') + '\n' + String(stderr ?? '')).replace(ANSI_ESCAPE_RE, '')
  const tests = parseSummaryField(combined, 'tests')
  const pass = parseSummaryField(combined, 'pass')
  const fail = parseSummaryField(combined, 'fail')
  const cancelled = parseSummaryField(combined, 'cancelled')
  const skipped = parseSummaryField(combined, 'skipped')
  const todo = parseSummaryField(combined, 'todo')
  const hasSummary = [tests, pass, fail, cancelled, skipped, todo].every((value) => Number.isSafeInteger(value) && value >= 0)
  const summary = hasSummary ? { tests, pass, fail, cancelled, skipped, todo } : null

  if (rawExitCode !== 0) {
    return { ok: false, exitCode: rawExitCode, rawExitCode, summary, reason: 'process-failed' }
  }
  if (!summary) {
    return { ok: false, exitCode: 1, rawExitCode, summary: null, reason: 'missing-test-summary' }
  }
  if (summary.tests <= 0) {
    return { ok: false, exitCode: 1, rawExitCode, summary, reason: 'zero-tests-executed' }
  }
  if (summary.fail > 0 || summary.cancelled > 0 || summary.skipped > 0 || summary.todo > 0 || summary.pass !== summary.tests) {
    return { ok: false, exitCode: 1, rawExitCode, summary, reason: 'incomplete-or-failing-tests' }
  }
  return { ok: true, exitCode: 0, rawExitCode, summary, reason: null }
}

export async function runRepoTests(worktree, command = DEFAULT_TEST_COMMAND) {
  const trimmed = command.trim()
  const isNodeTest = trimmed === 'node --test'
  const parts = trimmed.split(/\s+/)
  const bin = isNodeTest ? process.execPath : parts[0]
  const args = isNodeTest ? ['--test', '--test-reporter=spec'] : parts.slice(1)
  let rawExitCode = 0
  let stdout = ''
  let stderr = ''
  try {
    const result = await execFileAsync(bin, args, {
      cwd: worktree,
      env: cleanTestEnv(),
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    stdout = String(result.stdout ?? '')
    stderr = String(result.stderr ?? '')
  } catch (error) {
    rawExitCode = typeof error?.code === 'number' ? error.code : 1
    stdout = String(error?.stdout ?? '')
    stderr = String(error?.stderr ?? error?.message ?? '')
  }
  const evaluated = evaluateNodeTestResult({ exitCode: rawExitCode, stdout, stderr })
  return { command, stdout, stderr, ...evaluated }
}
