#!/usr/bin/env node
// Isolated GitHub CLI fixture for the research-delivery checks.
// Copied to <fixture>/bin/gh (no extension) and executed as CommonJS.
// It only reads the local issue thread and appends comments to that local fixture;
// it never contacts GitHub and never handles real credentials.
const fs = require('node:fs')
const path = require('node:path')
const dir = process.env.GH_RESEARCH_FIXTURE_DIR || ''
if (!dir) {
  process.stderr.write('GH_RESEARCH_FIXTURE_DIR is required')
  process.exit(2)
}
const threadPath = path.join(dir, 'issue-thread.json')
const thread = JSON.parse(fs.readFileSync(threadPath, 'utf8'))
const args = process.argv.slice(2)
fs.appendFileSync(path.join(dir, 'gh-calls.jsonl'), JSON.stringify({
  args,
  hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN),
  ghConfigDir: process.env.GH_CONFIG_DIR || '',
}) + '\n')
if (args.includes('--show-token') || args[0] === 'auth') {
  process.stderr.write('token or auth command forbidden')
  process.exit(2)
}
if (args.join(' ') === 'api --hostname github.com user --jq .login' && (process.env.GH_CONFIG_DIR || '').endsWith('/alice')) {
  process.stdout.write('alice\n')
  process.exit(0)
}
const targetRepo = 'github.com/acme-org/research-lab'
if (args[0] === 'issue' && args[1] === 'comment') {
  if (args[2] !== String(thread.issue.number) || args[3] !== '--repo' || args[4] !== targetRepo || args[5] !== '--body-file' || !args[6]) {
    process.stderr.write('unexpected comment target')
    process.exit(3)
  }
  const body = fs.readFileSync(args[6], 'utf8')
  const id = 1000 + thread.comments.length + 1
  const comment = {
    id,
    url: `https://github.com/acme-org/research-lab/issues/${thread.issue.number}#issuecomment-${id}`,
    author: { login: 'alice' },
    body,
    createdAt: new Date().toISOString(),
  }
  thread.comments.push(comment)
  fs.writeFileSync(threadPath, JSON.stringify(thread, null, 2) + '\n')
  process.stdout.write(comment.url + '\n')
  process.exit(0)
}
if (args[0] === 'issue' && args[1] !== 'view') {
  process.stderr.write('unexpected issue subcommand')
  process.exit(2)
}
if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo' && args[4] === targetRepo) {
  if (Number(args[2]) !== thread.issue.number) {
    process.stderr.write('unknown fixture issue')
    process.exit(3)
  }
  if (args[5] === '--json' && args[6] === 'comments') {
    process.stdout.write(JSON.stringify({ comments: thread.comments }))
    process.exit(0)
  }
  process.stdout.write(JSON.stringify(thread.issue))
  process.exit(0)
}
process.stderr.write('unexpected gh args: ' + args.join(' '))
process.exit(3)
