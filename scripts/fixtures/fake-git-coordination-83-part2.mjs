#!/usr/bin/env node
// Strict local git wrapper for Ghost-Hive #83 part-2 isolated Host.
// Maps only fixture github URLs (and remote names resolving to those URLs) to local bare repos;
// blocks every other network URL with exit 2 and logs all rewrites/rejections.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const mapPath = process.env.HIVE_FAKE_GIT_P2_MAP || path.join(dir, '..', 'p2-git-map.json')
const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'))
const argv = process.argv.slice(2)
const log = (entry) => fs.appendFileSync(map.logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
const isNet = v => /^(?:https?|ssh|git):\/\//i.test(v) || /^git@[^:/\s]+:/i.test(v)

let cwd = process.cwd()
for (let i = 0; i < argv.length - 1; i++) if (argv[i] === '-C') cwd = argv[i + 1]

const rewritten = argv.map(a => a)
const vi = rewritten.findIndex(a => ['fetch', 'push', 'ls-remote', 'clone'].includes(a))
if (vi >= 0) {
  // Find first non-flag argument after verb (remote name or URL)
  for (let k = vi + 1; k < rewritten.length; k++) {
    const a = rewritten[k]
    if (a === '--') { k++; continue }
    if (a.startsWith('-')) {
      if (['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--upload-pack', '--receive-pack', '--exec', '-o', '--push-option', '--server-option'].includes(a)) k++
      continue
    }
    if (map.remoteMap[a]) {
      log({ event: 'rewrite-url', from: a, to: map.remoteMap[a] })
      rewritten[k] = map.remoteMap[a]
    } else if (isNet(a)) {
      log({ event: 'reject-network', url: a })
      process.stderr.write('fake git: network URL blocked in isolated part-2 check: ' + a + '\n')
      process.exit(2)
    } else if (!path.isAbsolute(a) && !a.includes('/')) {
      // Remote name such as 'origin': resolve its configured URL and map to local bare so git never hits network.
      const cfg = spawnSync('/usr/bin/git', ['-C', cwd, 'config', '--get', 'remote.' + a + '.url'], { encoding: 'utf8' })
      const url = (cfg.stdout || '').trim()
      if (url && map.remoteMap[url]) {
        log({ event: 'rewrite-remote-name', name: a, from: url, to: map.remoteMap[url] })
        rewritten[k] = map.remoteMap[url]
      } else {
        log({ event: 'reject-unmapped-remote', name: a, url })
        process.stderr.write('fake git: unmapped remote name blocked: ' + a + '\n')
        process.exit(2)
      }
    } else if (isNet(a)) {
      log({ event: 'reject-network', url: a }); process.exit(2)
    } else {
      // Local filesystem path: allow ONLY paths inside this isolated fixture root.
      const abs = path.resolve(cwd, a)
      if (map.fixtureRoot && abs !== map.fixtureRoot && !abs.startsWith(map.fixtureRoot + path.sep)) {
        log({ event: 'reject-outside-fixture-path', arg: a, resolved: abs })
        process.stderr.write('fake git: local remote path outside isolated fixture blocked: ' + abs + '\n')
        process.exit(2)
      }
    }
    break
  }
}
// Also reject any remaining standalone network URL anywhere in args (other positions like refspec URLs).
for (const a of rewritten) {
  if (isNet(a)) { log({ event: 'reject-network', url: a }); process.stderr.write('fake git: network URL blocked: ' + a + '\n'); process.exit(2) }
}
const r = spawnSync('/usr/bin/git', rewritten, { stdio: 'inherit', env: process.env })
if (r.error) { process.stderr.write(String(r.error) + '\n'); process.exit(1) }
process.exit(r.status ?? 1)
