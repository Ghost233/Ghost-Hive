#!/usr/bin/env node
const fs = require('node:fs')
const log = __GH_LOG_PATH__
const scenarioFile = __SCENARIO_FILE__
const args = process.argv.slice(2)
const cfg = process.env.GH_CONFIG_DIR || ''
fs.appendFileSync(log, JSON.stringify({
  args,
  hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN),
  ghConfigDir: cfg,
}) + '\n')
if (args.includes('--show-token') || args[0] === 'auth' || (args[0] === 'issue' && args[1] !== 'view')) {
  process.stderr.write('write or token command forbidden')
  process.exit(2)
}
if (args.join(' ') === 'api --hostname github.com user --jq .login' && cfg.endsWith('/alice')) {
  process.stdout.write('alice\n')
  process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo' && args[4] === 'github.com/acme-org/service-alpha') {
  const scenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'))
  const issue = scenario.issues[String(Number(args[2]))]
  if (issue) {
    process.stdout.write(JSON.stringify(issue))
    process.exit(0)
  }
}
process.stderr.write('unexpected gh args: ' + args.join(' '))
process.exit(3)
