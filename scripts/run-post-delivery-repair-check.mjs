#!/usr/bin/env node
// #215 isolated post-delivery incremental repair check.
// Uses isolated synthetic stores, a copied in-process DSH plugin entry, fake native
// sessionController/prompt receipts, fake gh loopback and temporary git repos; no real
// DSH Host, model, GitHub remote, real config, main checkout or desktop writes.
// Entry difference vs #216: this runner covers lib/integration/post-delivery-repair*.js,
// its index.js hooks and the independent tests/rework/post-delivery-repair*.test.mjs.
// The integration fixture is a copy (post-delivery-repair-scene.mjs) and never creates
// plugin/node_modules symlinks; host peers resolve via --import host-resolver-hook.mjs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const args = process.argv.slice(2)
let out = path.join(os.tmpdir(), 'hive215-post-delivery-repair-evidence.json')
let keepTemp = false
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out') out = path.resolve(args[++i])
  else if (args[i] === '--keep-temp') keepTemp = true
  else throw new Error('unknown argument: ' + args[i])
}
const steps = [
  { name: 'post-delivery-repair (isolated) + wiring-entry (real index tool registration)', files: ['tests/rework/post-delivery-repair.test.mjs', 'tests/wiring-entry.test.mjs'], timeoutMs: 180000 },
  { name: 'post-delivery-repair real plugin tools + isolated native/fake GitHub integration', files: ['tests/rework/post-delivery-repair.integration.test.mjs'], timeoutMs: 420000 },
]
const report = { startedAt: new Date().toISOString(), node: process.version, isolation: { syntheticStores: true, tempRoot: os.tmpdir(), host: false, realGithubWrites: 0, symlinksCreated: 0 }, steps: [] }
let failed = 0
for (const step of steps) {
  const command = process.execPath
  const argv = ['--import', './tests/rework/host-resolver-hook.mjs', '--test', ...step.files]
  const run = spawnSync(command, argv, { cwd: root, encoding: 'utf8', timeout: step.timeoutMs ?? 180000, maxBuffer: 16 * 1024 * 1024 })
  const ok = run.status === 0
  if (!ok) failed += 1
  report.steps.push({ name: step.name, command: command + ' ' + argv.join(' '), exitCode: run.status, passed: ok, stdout: run.stdout, stderr: run.stderr })
  process.stdout.write((ok ? 'PASS ' : 'FAIL ') + step.name + ' (exit ' + run.status + ')\n')
  if (!ok) { process.stdout.write(run.stdout); process.stderr.write(run.stderr) }
}
report.finishedAt = new Date().toISOString()
report.summary = { total: steps.length, passed: steps.length - failed, failed }
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n')
process.stdout.write('evidence: ' + out + '\n')
if (!keepTemp) { /* per-test temp dirs clean themselves; no shared temp root created here */ }
process.exit(failed > 0 ? 1 : 0)
