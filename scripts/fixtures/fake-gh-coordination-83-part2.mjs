#!/usr/bin/env node
// Part-2 loopback gh wrapper for Ghost-Hive #83 final joint check.
// Runs ONLY against per-run local bare repos and per-run store files recorded in p2-gh-map.json.
// Supports an explicit hang-after-bare-merge control mode so the isolated Host can be SIGKILLed
// in the real window between bare git merge and response persistence.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const mapPath = process.env.HIVE_FAKE_GH_P2_MAP || path.join(dir, '..', 'p2-gh-map.json')
const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'))
const args = process.argv.slice(2)
const logWrapper = (entry) => fs.appendFileSync(map.wrapperLogFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')

const childBaseEnv = (baseRepo) => ({
  ...process.env,
  HIVE_FAKE_GH_LOG: map.ghLogFile,
  HIVE_FAKE_GH_STORE: map.storeFile,
  HIVE_FAKE_GH_ISSUE_STORE: map.issueStoreFile,
  HIVE_FAKE_GH_BARE: map.bareByRepo[baseRepo] ?? map.bareByRepo.alpha,
  HIVE_LOOPBACK_GH_PATH: map.loopbackScript,
  HIVE_FAKE_GH_MODE: 'ok',
})

const apiArgs = args[0] === 'api' && !args.includes('--method') ? ['api', '--method', 'GET', ...args.slice(1)] : args
const tokens = apiArgs[0] === 'api' ? apiArgs.slice(1) : apiArgs
const pathIdx = tokens.findIndex(t => t.startsWith('repos/') || t === 'user')
const pathArg = pathIdx >= 0 ? tokens[pathIdx] : ''
const mMatch = /^repos\/([^/]+)\/([^/]+)\/(.*)$/.exec(pathArg)
const baseRepo = mMatch ? mMatch[2] : (pathArg === 'user' ? 'alpha' : 'alpha')
let method = null
for (let i = 0; i < tokens.length; i++) if (tokens[i] === '--method') method = tokens[i + 1]

const prMergeMatch = /^repos\/([^/]+)\/[^/]+\/pulls\/(\d+)\/merge$/.exec(pathArg)
const isMergePut = method === 'PUT' && Boolean(prMergeMatch)
let control = {}
try { control = JSON.parse(fs.readFileSync(map.controlFile, 'utf8')) } catch {}

if (isMergePut && control.alphaMergeMode === 'hang-after-merge' && baseRepo === 'alpha') {
  const prNumber = Number(prMergeMatch[1])
  const env = childBaseEnv(baseRepo)
  const res = spawnSync(process.execPath, [map.loopbackScript, ...apiArgs], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  let mergeSha = null
  try { mergeSha = JSON.parse(res.stdout || '{}').sha ?? null } catch {}
  logWrapper({ api: 'merge-put', repo: baseRepo, number: prNumber, exitCode: res.status, mergeSha, phase: 'bare-merge-landed-before-response' })
  fs.writeFileSync(map.hangMarkerFile, JSON.stringify({ mergeSha, prNumber, repo: baseRepo, wrapperPid: process.pid, landedAt: new Date().toISOString() }) + '\n')
  const sab = new Int32Array(new SharedArrayBuffer(4))
  const t0 = Date.now()
  while (!fs.existsSync(map.releaseMarkerFile) && Date.now() - t0 < 120000) Atomics.wait(sab, 0, 0, 200)
  process.stdout.write(res.stdout || '')
  process.exit(res.status ?? 0)
}

const protMatch = /^repos\/([^/]+)\/[^/]+\/branches\/([^/]+)\/protection$/.exec(pathArg)
// Fixture loopback policy for dev integration branch: strict branch protection only on formal main
// (loopback script models formal main protection on dev in shared scratch; integration merges land on dev
// via reviewed integration-settle policy, so dev protection read here returns required check context unit-tests).
if (protMatch && method === 'GET' && protMatch[2] === 'dev') {
  const body = {
    required_status_checks: { contexts: ['unit-tests'], strict: false },
    required_pull_request_reviews: null,
    enforce_admins: false,
    restrictions: null,
    required_linear_history: false,
    required_conversation_resolution: false,
    required_signatures: { enabled: false },
  }
  logWrapper({ api: 'branch-protection-read', branch: 'dev', repo: baseRepo, mode: 'p2-dev-protection-fixture', contexts: ['unit-tests'] })
  process.stdout.write(JSON.stringify(body) + '\n')
  process.exit(0)
}

const env = childBaseEnv(baseRepo)
const res = spawnSync(process.execPath, [map.fakeGhScript, ...apiArgs], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
if (isMergePut) {
  let mergeSha = null
  try { mergeSha = JSON.parse(res.stdout || '{}').sha ?? null } catch {}
  logWrapper({ api: 'merge-put', repo: baseRepo, number: Number(prMergeMatch[2] || prMergeMatch[1]), exitCode: res.status, mergeSha, phase: 'normal' })
} else if (method && method !== 'GET' || (pathArg && pathArg.endsWith('/events'))) {
  // issue PATCH/POST logged by loopback too; keep wrapper log for issue writes compact and explicit
  if (method && method !== 'GET') logWrapper({ api: 'write-non-merge', method, path: pathArg, repo: baseRepo, exitCode: res.status })
}
if (res.stdout) process.stdout.write(res.stdout)
if (res.stderr) process.stderr.write(res.stderr)
process.exit(res.status ?? 1)