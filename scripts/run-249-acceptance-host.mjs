#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const output = path.join(repo, 'docs/evidence/277-isolated-host.json')
const fixture = new URL('./fixtures/hive-277-acceptance.mjs', import.meta.url).href
const candidate = '7efd6ef683ca4786258fc8ecfd4a4feb24ae0f8ad662834b17237116f46f043a'
const pinnedDirectories = ['plugin/dsh-ghost-hive', 'scripts/hive-timeline-isolation-probe']
const pinnedFiles = [
  'scripts/run-managed-cutover-host-check.mjs',
  'scripts/fixtures/hive-cutover-host.mjs',
  'scripts/h217-resolve-hooks.mjs',
  'scripts/lib/timeline-isolation-eval.mjs',
  'scripts/mock-timeline-isolation-llm.mjs',
]

function verifyCandidate() {
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  const head = git('rev-parse', 'HEAD').trim()
  try {
    git('merge-base', '--is-ancestor', candidate, head)
  } catch (error) {
    throw new Error(`验收 HEAD ${head} 必须为固定候选 ${candidate} 或其后代`, { cause: error })
  }

  const scope = [...pinnedDirectories, ...pinnedFiles]
  const committedChanges = git('diff-tree', '-r', '--name-only', '-z', candidate, head, '--', ...scope).split('\0').filter(Boolean)
  assert.equal(committedChanges.length, 0, `当前 HEAD 含固定候选范围内的提交差异：${committedChanges.join('、')}`)
  const candidateFiles = new Map(git('ls-tree', '-r', '-z', candidate, '--', ...scope).split('\0').filter(Boolean).map(entry => {
    const separator = entry.indexOf('\t')
    const [mode, type, oid] = entry.slice(0, separator).split(' ')
    const relative = entry.slice(separator + 1)
    assert.ok(type === 'blob' && ['100644', '100755'].includes(mode), `固定候选包含无法核验的输入：${relative}`)
    return [relative, { mode, oid }]
  }))
  const tracked = new Set(git('ls-files', '-z', '--', ...scope).split('\0').filter(Boolean))
  const localFiles = new Set(pinnedFiles)
  for (const directory of pinnedDirectories) {
    const absolute = path.join(repo, directory)
    assert.equal(fs.realpathSync(absolute), absolute, `固定候选目录不可经符号链接加载：${directory}`)
    for (const entry of fs.readdirSync(absolute, { recursive: true, withFileTypes: true })) {
      if (!entry.isDirectory()) localFiles.add(path.relative(repo, path.join(entry.parentPath, entry.name)))
    }
  }
  for (const relative of new Set([...localFiles, ...tracked])) {
    assert.ok(candidateFiles.has(relative), `固定候选范围内存在新增或未跟踪文件：${relative}`)
  }

  const paths = [...candidateFiles.keys()]
  for (const relative of paths) {
    assert.ok(tracked.has(relative) && localFiles.has(relative), `固定候选文件缺失或未跟踪：${relative}`)
    const absolute = path.join(repo, relative)
    const stat = fs.lstatSync(absolute)
    assert.ok(stat.isFile() && fs.realpathSync(absolute) === absolute, `固定候选输入必须为原路径上的普通文件：${relative}`)
    const mode = stat.mode & 0o100 ? '100755' : '100644'
    assert.equal(mode, candidateFiles.get(relative).mode, `固定候选文件模式不符：${relative}`)
  }
  const hashes = git('hash-object', '--no-filters', '--', ...paths).trim().split('\n')
  for (const [index, relative] of paths.entries()) {
    assert.equal(hashes[index], candidateFiles.get(relative).oid, `固定候选工作树文件内容不符：${relative}`)
  }
  return { baseline: candidate, head, verifiedFiles: paths.length }
}

const verified = verifyCandidate()
console.log('VERIFIED CANDIDATE', JSON.stringify(verified))
const cutover = fs.readFileSync(path.join(repo, 'scripts/run-managed-cutover-host-check.mjs'), 'utf8')

function replaceSection(source, start, end, replacement) {
  const begin = source.indexOf(start)
  const finish = source.indexOf(end, begin + start.length)
  assert.ok(begin >= 0 && finish > begin, `Missing #276 setup section: ${start}`)
  return source.slice(0, begin) + replacement + source.slice(finish)
}

// Reuse isolated boot and cleanup from #276. Run its original assertions independently.
const scenarioStart = cutover.indexOf('    const ordinary = ')
const cleanupStart = cutover.lastIndexOf('  } catch (error) {')
assert.ok(scenarioStart > 0 && cleanupStart > scenarioStart)
let setup = cutover.slice(0, scenarioStart)
setup = setup.replace("from './lib/timeline-isolation-eval.mjs'", `from ${JSON.stringify(new URL('./lib/timeline-isolation-eval.mjs', import.meta.url).href)}`)
setup = setup.replace("const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')", `const REPO = ${JSON.stringify(repo)}`)
setup = setup.replace("const EVIDENCE = path.join(REPO, 'docs/evidence/276-managed-cutover.json')", `const EVIDENCE = ${JSON.stringify(output)}`)
setup = replaceSection(setup, '    evidence.baseline = ', '    const dshVersion = ', `    Object.assign(evidence, ${JSON.stringify(verified)})\n`)
const fixtureCopy = "fs.copyFileSync(path.join(REPO, 'scripts/fixtures/hive-cutover-host.mjs'), path.join(fixtureDir, 'index.mjs'))"
const fixtureRoutes = [
  "      } else if (req.url === '/archive-fixture-session') {",
  '        await ctx.workspaceRegistry.archiveSession(args.sessionId)',
  '        result = { archived: (ctx.workspaceRegistry.archivedSessionIds ?? []).includes(args.sessionId) }',
  "      } else if (req.url === '/recovery-result') {",
  '        result = { texts: recoveryResults.get(args.sessionId) ?? [] }',
].join(String.fromCharCode(10))
setup = setup.replace(fixtureCopy, [
  "const originalFixture = fs.readFileSync(path.join(REPO, 'scripts/fixtures/hive-cutover-host.mjs'), 'utf8')",
  "const recoveryObserver = \"  const recoveryResults = new Map(); ctx.on('tools/result', (exec, result) => { if (exec.name === 'hive_recover_from_ticket') recoveryResults.set(exec.agent.session.id, (result.content ?? []).filter(item => item.type === 'text').map(item => item.text)); return undefined }, { global: true })\"",
  "const observedFixture = originalFixture.replace('  const server =', recoveryObserver + String.fromCharCode(10) + '  const server =')",
  `fs.writeFileSync(path.join(fixtureDir, 'index.mjs'), observedFixture.replace("      } else if (req.url === '/state') {", ${JSON.stringify(fixtureRoutes)} + String.fromCharCode(10) + "      } else if (req.url === '/state') {"))`,
].join(String.fromCharCode(10)))
setup = replaceSection(setup, "    fs.writeFileSync(path.join(binDir, 'gh'),", '    hostEnv.PATH = ', [
  "    const mockGh = path.join(REPO, 'scripts/fixtures/hive-277-gh.mjs')",
  "    hostEnv.HIVE_277_GH_FIXTURE = path.join(temp, 'github-fixture.json')",
  "    hostEnv.HIVE_277_GH_LOG = path.join(rawDir, 'github.jsonl')",
  "    fs.writeFileSync(path.join(binDir, 'gh'), ['#!/bin/sh', 'exec ' + JSON.stringify(NODE) + ' ' + JSON.stringify(mockGh) + ' \"$@\"', ''].join('\\n'), { mode: 0o700 })",
  '',
].join(String.fromCharCode(10)))
const modelImport = `import { decideAcceptanceCall } from ${JSON.stringify(fixture)}\n`
setup = setup.replace('    fs.writeFileSync(mockPath, mockSource.replace(mockAnchor, () => [', `    fs.writeFileSync(mockPath, ${JSON.stringify(modelImport)} + mockSource.replace(mockAnchor, () => [`)
const modelCall = '  const acceptance = decideAcceptanceCall({ messages, textOf, tools: extractToolNames(body), requestSeq }); if (acceptance) return acceptance'
setup = setup.replace('      "  const takeover = ', `      ${JSON.stringify(modelCall)},
      "  const takeover = `)
const scenario = [
  `    const { checkRecovery, checkHandover } = await import(${JSON.stringify(fixture)})`,
  '    await checkRecovery({ api, control, fixture, hostEnv, workspace, execFileAsync, readMockLog, fs, assert, evidence })',
  "    console.log('PASS native ledger-free recovery')",
  '    await checkHandover({ api, control, fixture, hostEnv, execFileAsync, readMockLog, fs, assert, evidence, sleep })',
  "    console.log('PASS native same-worktree handover')",
  '    evidence.passed = true',
  '',
].join(String.fromCharCode(10))

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-277-runner-'))
try {
  const runner = path.join(temporary, 'run.mjs')
  fs.writeFileSync(runner, setup + scenario + cutover.slice(cleanupStart), { mode: 0o600 })
  const child = spawn(process.execPath, [runner], { stdio: 'inherit' })
  const [exitCode, signal] = await once(child, 'exit')
  if (signal) console.error(`Isolated host runner stopped by ${signal}`)
  process.exitCode = exitCode ?? 1
} finally {
  fs.rmSync(temporary, { recursive: true, force: true })
}
