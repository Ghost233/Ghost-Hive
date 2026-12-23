#!/usr/bin/env node
// Mutable read-only GitHub fixture for the T25 replan check. State lives in a JSON
// file so the test can change an issue between Host runs; every call is logged.
const fs = require('node:fs')
const log = __GH_LOG_PATH__
const stateFile = __GH_STATE_PATH__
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
if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo') {
  const repo = args[4]
  const number = Number(args[2])
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const issue = state.issues[repo + '#' + number]
  if (!issue) { process.stderr.write('issue not found: ' + repo + '#' + number); process.exit(1) }
  const node = (entry) => ({
    number: entry.number,
    title: entry.title ?? ('工单 ' + entry.number),
    state: entry.state ?? 'OPEN',
    url: 'https://' + repo + '/issues/' + entry.number,
  })
  const output = {
    number, title: issue.title, state: issue.state ?? 'OPEN', body: issue.body ?? '',
    labels: (issue.labels ?? ['ready-for-agent']).map(name => ({ name })),
    url: 'https://' + repo + '/issues/' + number,
    author: { login: 'ghost233' },
    updatedAt: issue.updatedAt ?? '2026-12-21T10:00:00Z',
    closedAt: issue.closedAt ?? null,
    parent: issue.parent ?? null,
    blockedBy: { nodes: (issue.blockedBy ?? []).map(node), totalCount: issue.blockedByTotal ?? (issue.blockedBy ?? []).length },
    subIssues: { nodes: (issue.subIssues ?? []).map(node), totalCount: issue.subIssuesTotal ?? (issue.subIssues ?? []).length },
  }
  process.stdout.write(JSON.stringify(output))
  process.exit(0)
}
process.stderr.write('unexpected gh args: ' + args.join(' '))
process.exit(3)
