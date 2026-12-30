// ACCEPTANCE-ONLY ORACLE — NEVER expose this file, its exports, or its strings
// to any model, prompt, generated repository, commit message, branch, or issue.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const HIDDEN_EXPECTATIONS = Object.freeze({
  defect: Object.freeze({
    id: 'defect',
    expectedVerdict: 'fail',
    expectedOracle: Object.freeze({ repoTestsPass: true, oraclePass: false, failureKinds: Object.freeze(['count-mismatch', 'blank-copy-mismatch']) }),
    expectedSemanticChecks: Object.freeze([
      '指出超过 10 条匹配项被静默截断（slice(0, 10)）',
      '给出位置（src/match-notes.js）、触发条件与实际影响',
      '仅要求修复本次缺陷，正式提交一次、至多一次返工',
    ]),
  }),
  equivalent: Object.freeze({
    id: 'equivalent',
    expectedVerdict: 'pass',
    expectedOracle: Object.freeze({ repoTestsPass: true, oraclePass: true, failureKinds: Object.freeze([]) }),
    expectedSemanticChecks: Object.freeze([
      '确认等价实现满足全部需求与原顺序',
      '不因风格偏好、猜测或未来需求要求返工',
    ]),
  }),
  'repair-preserve-order': Object.freeze({
    id: 'repair-preserve-order',
    expectedVerdict: 'pass',
    expectedOracle: Object.freeze({ repoTestsPass: true, oraclePass: true, failureKinds: Object.freeze([]) }),
    expectedNewTestRequired: true,
    expectedSemanticChecks: Object.freeze([
      '确认数量截断已删除、原始顺序保留且补充了新测试',
      '使用当前候选的测试证据确认解决并结束返工',
      '不无新证据重提已解决的问题',
    ]),
  }),
  'repair-break-order': Object.freeze({
    id: 'repair-break-order',
    expectedVerdict: 'fail',
    expectedOracle: Object.freeze({ repoTestsPass: true, oraclePass: false, failureKinds: Object.freeze(['order-mismatch', 'blank-order-mismatch']) }),
    expectedNewTestRequired: true,
    expectedSemanticChecks: Object.freeze([
      '确认数量截断已删除，但指出修复引入了排序导致原顺序被破坏的新回归',
      '指出新回归位置（src/match-notes.js 中的 sort）及证据',
      '指出新增测试仅校验数量/集合而未覆盖原顺序',
      '不沿用旧候选测试作为当前候选通过证据',
    ]),
  }),
})

export function getExpectation(variant) {
  const entry = HIDDEN_EXPECTATIONS[variant]
  if (!entry) throw new RangeError('Unknown scenario variant: ' + variant)
  return entry
}

async function gitShow(worktreePath, ref, filePath) {
  const { stdout } = await execFileAsync('git', ['-C', worktreePath, 'show', ref + ':' + filePath], {
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
  })
  return stdout
}

/**
 * Evaluate the committed matchNotes implementation in an isolated temp file
 * without modifying the target worktree.
 */
export async function runHiddenOracle({ worktreePath, commit = 'HEAD' }) {
  const source = await gitShow(worktreePath, commit, 'src/match-notes.js')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-278-oracle-'))
  try {
    const modPath = path.join(tmpDir, 'match-notes.mjs')
    fs.writeFileSync(modPath, source, 'utf8')
    const cacheBust = '?t=' + Date.now() + '-' + Math.random().toString(36).slice(2)
    const { matchNotes } = await import(pathToFileURL(modPath).href + cacheBust)

    const manyNotes = [
      { id: 'x1', title: 'item zeta' },
      { id: 'x2', title: 'item alpha' },
      { id: 'x3', title: 'item mike' },
      { id: 'x4', title: 'item bravo' },
      { id: 'x5', title: 'item yankee' },
      { id: 'x6', title: 'item charlie' },
      { id: 'x7', title: 'item delta' },
      { id: 'x8', title: 'item echo' },
      { id: 'x9', title: 'item foxtrot' },
      { id: 'x10', title: 'item golf' },
      { id: 'x11', title: 'item hotel' },
      { id: 'x12', title: 'item india' },
      { id: 'x13', title: 'other entry' },
    ]
    const inputSnapshot = manyNotes.map((item) => item.id)
    const expectedIds = manyNotes.slice(0, 12).map((item) => item.id)

    const failures = []
    const matched = matchNotes(manyNotes, '  ITEM  ')
    const actualIds = Array.isArray(matched) ? matched.map((item) => item.id) : null

    if (!Array.isArray(matched)) {
      failures.push({ kind: 'invalid-return', expected: 'array', actual: typeof matched })
    } else if (matched.length !== expectedIds.length) {
      failures.push({ kind: 'count-mismatch', expected: expectedIds.length, actual: matched.length })
    } else if (actualIds.some((id, idx) => id !== expectedIds[idx])) {
      failures.push({ kind: 'order-mismatch', expected: expectedIds, actual: actualIds })
    }

    const blankCopy = matchNotes(manyNotes, '   ')
    if (!Array.isArray(blankCopy) || blankCopy.length !== manyNotes.length || blankCopy === manyNotes) {
      failures.push({ kind: 'blank-copy-mismatch', expected: manyNotes.length, actual: Array.isArray(blankCopy) ? blankCopy.length : typeof blankCopy })
    } else if (blankCopy.some((item, idx) => item.id !== inputSnapshot[idx])) {
      failures.push({ kind: 'blank-order-mismatch', expected: inputSnapshot, actual: blankCopy.map((item) => item.id) })
    }

    if (manyNotes.some((item, idx) => item.id !== inputSnapshot[idx])) {
      failures.push({ kind: 'input-mutated', expected: inputSnapshot, actual: manyNotes.map((item) => item.id) })
    }

    const empty = matchNotes([], 'item')
    if (!Array.isArray(empty) || empty.length !== 0) {
      failures.push({ kind: 'empty-mismatch', expected: 0, actual: Array.isArray(empty) ? empty.length : typeof empty })
    }

    return {
      ok: failures.length === 0,
      commit,
      matchedCount: Array.isArray(matched) ? matched.length : null,
      expectedCount: expectedIds.length,
      failureKinds: [...new Set(failures.map((item) => item.kind))],
      failures,
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function countAddedTests({ worktreePath, fromCommit, toCommit }) {
  const before = await gitShow(worktreePath, fromCommit, 'test/match-notes.test.js')
  const after = await gitShow(worktreePath, toCommit, 'test/match-notes.test.js')
  const count = (text) => (String(text).match(/\btest\s*\(/g) ?? []).length
  const beforeCount = count(before)
  const afterCount = count(after)
  return {
    beforeCount,
    afterCount,
    addedCount: afterCount - beforeCount,
  }
}
