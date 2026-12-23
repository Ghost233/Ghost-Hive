#!/usr/bin/env node
// Loopback gh for #83 joint verification: `gh issue view` + REST api from one shared issue store,
// delegating all `gh api` REST paths (pulls, protection, check-runs, issues, events, user) to gh-protected-merge-loopback.mjs.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const logPath = process.env.HIVE_FAKE_GH_LOG
const issueStorePath = process.env.HIVE_FAKE_GH_ISSUE_STORE
if (logPath) fs.appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), argv: args }) + '\n')

if (args[0] === '--version' || args.join(' ') === 'version') {
  process.stdout.write('gh version 2.60.0 (coordination-83 loopback)\n')
  process.exit(0)
}

if (args[0] === 'issue' && args[1] === 'view') {
  const number = Number(args[2])
  const repoIdx = args.indexOf('--repo')
  const repoFull = repoIdx >= 0 ? args[repoIdx + 1] : ''
  const repoParts = repoFull.split('/')
  const repoName = repoParts[repoParts.length - 1]
  const doc = JSON.parse(fs.readFileSync(issueStorePath, 'utf8'))
  const issue = doc.issues.find(item => item.number === number && item.repo === repoName)
  if (!issue) { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1) }
  const subNodes = (issue.subIssues ?? []).map(sub => typeof sub === 'number'
    ? { number: sub, title: '子单 ' + sub, state: 'OPEN', url: 'https://github.com/' + repoParts[repoParts.length - 2] + '/' + repoName + '/issues/' + sub }
    : { number: sub.number, title: sub.title, state: String(sub.state ?? 'OPEN').toUpperCase(), url: sub.url })
  const url = issue.url ?? ('https://github.com/' + repoParts[repoParts.length - 2] + '/' + repoName + '/issues/' + issue.number)
  const out = {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    state: String(issue.state).toUpperCase(),
    labels: (issue.labels ?? []).map(name => typeof name === 'string' ? { name } : name),
    url,
    author: { login: issue.author ?? 'alice' },
    updatedAt: issue.updatedAt ?? issue.closedAt ?? '2026-12-22T10:00:00Z',
    closedAt: issue.state === 'closed' ? (issue.closedAt ?? null) : null,
    parent: null,
    blockedBy: { nodes: [], totalCount: 0 },
    subIssues: { nodes: subNodes, totalCount: subNodes.length },
  }
  process.stdout.write(JSON.stringify(out))
  process.exit(0)
}

const loopback = process.env.HIVE_LOOPBACK_GH_PATH || fileURLToPath(new URL('./gh-protected-merge-loopback.mjs', import.meta.url))
const apiArgs = args[0] === 'api' && !args.includes('--method') ? ['api', '--method', 'GET', ...args.slice(1)] : args
const res = spawnSync(process.execPath, [loopback, ...apiArgs], { env: process.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
if (res.stdout) process.stdout.write(res.stdout)
if (res.stderr) process.stderr.write(res.stderr)
process.exit(res.status ?? 1)
