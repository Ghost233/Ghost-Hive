#!/usr/bin/env node
// Read-only gh fixture for T24b external-change verification. Copied to <temp>/bin/gh (CommonJS).
const fs = require('node:fs')
const log = __GH_LOG_PATH__
const statePath = process.env.HIVE_GH_STATE
const args = process.argv.slice(2)
const cfg = process.env.GH_CONFIG_DIR || ''
fs.appendFileSync(log, JSON.stringify({
  args,
  hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN),
  ghConfigDir: cfg,
}) + '\n')

const writeFlag = args.some(arg => ['-X', '--method', '-f', '--field', '--raw-field', '--input'].includes(arg))
const forbidden = args.includes('--show-token') || args[0] === 'auth' || (args[0] === 'issue' && args[1] !== 'view') || (args[0] === 'api' && writeFlag)
if (forbidden) {
  process.stderr.write('write or token command forbidden')
  process.exit(2)
}

if (args.join(' ') === 'api --hostname github.com user --jq .login') {
  if (cfg.endsWith('/alice')) { process.stdout.write('alice\n'); process.exit(0) }
  process.stderr.write('not logged in')
  process.exit(1)
}

let state
try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch {
  process.stderr.write('fixture state unavailable')
  process.exit(4)
}

if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo' && args[4] === 'github.com/acme-org/service-alpha') {
  const issue = state.issues[String(Number(args[2]))]
  if (!issue) { process.stderr.write('issue not found'); process.exit(1) }
  const view = { ...issue }
  delete view.events
  process.stdout.write(JSON.stringify(view))
  process.exit(0)
}

if (args[0] === 'api' && args.includes('--hostname') && args.includes('github.com')) {
  const endpoint = args.find(arg => arg.startsWith('repos/'))
  const match = /^repos\/acme-org\/service-alpha\/issues\/(\d+)\/events$/.exec(endpoint ?? '')
  if (match) {
    const issue = state.issues[match[1]]
    if (!issue) { process.stderr.write('issue not found'); process.exit(1) }
    // --paginate --slurp returns an array of pages; one page here.
    process.stdout.write(JSON.stringify([issue.events ?? []]))
    process.exit(0)
  }
}

process.stderr.write('unexpected gh args: ' + args.join(' '))
process.exit(3)