#!/usr/bin/env node
// Strict synthetic gh for the T35 isolated check. Reads its issue table from
// GH_STATE, appends every call to GH_LOG, and refuses anything not listed here.
// It never talks to GitHub and never reads a token.
import fs from 'node:fs'

const args = process.argv.slice(2)
const statePath = process.env.GH_STATE
const logPath = process.env.GH_LOG
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))

function log(record) {
  fs.appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), args, ...record }) + '\n')
}

function save() {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n')
}

function fail(message) {
  log({ ok: false, error: message, tokenPresent: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN) })
  process.stderr.write('gh: ' + message + '\n')
  process.exit(1)
}

function repoOf(value) {
  if (!value || !/^[^/]+\/[^/]+$/.test(value)) fail('--repo must be owner/repo')
  return value
}

function issueOf(repo, number) {
  const issue = state.issues.find(item => item.repo === repo && item.number === Number(number))
  if (!issue) fail('issue ' + repo + '#' + number + ' not found')
  return issue
}

if (args[0] === 'api' && args.includes('user')) {
  log({ ok: true, result: state.login })
  process.stdout.write(state.login + '\n')
  process.exit(0)
}

if (args[0] === 'issue' && args[1] === 'view') {
  const number = args[2]
  const repo = repoOf(args[args.indexOf('--repo') + 1])
  const issue = issueOf(repo, number)
  const fields = (args[args.indexOf('--json') + 1] ?? '').split(',').filter(Boolean)
  const out = {}
  for (const field of fields) {
    if (field === 'state') out.state = issue.state.toUpperCase()
    else if (field === 'title') out.title = issue.title
    else if (field === 'closedAt') out.closedAt = issue.closedAt ?? null
    else if (field === 'url') out.url = issue.url
    else fail('unsupported --json field ' + field)
  }
  log({ ok: true, repo, number: issue.number })
  process.stdout.write(JSON.stringify(out) + '\n')
  process.exit(0)
}

if (args[0] === 'issue' && args[1] === 'reopen') {
  const number = args[2]
  const repo = repoOf(args[args.indexOf('--repo') + 1])
  const issue = issueOf(repo, number)
  if (issue.state !== 'open') {
    issue.state = 'open'
    issue.closedAt = null
    issue.events.push({ id: String(state.nextEventId++), event: 'reopened', actor: state.login, at: new Date().toISOString() })
    save()
  }
  log({ ok: true, repo, number: issue.number, write: 'reopen' })
  process.stdout.write(issue.url + '\n')
  process.exit(0)
}

if (args[0] === 'issue' && args[1] === 'create') {
  const repo = repoOf(args[args.indexOf('--repo') + 1])
  const title = args[args.indexOf('--title') + 1]
  const bodyFile = args[args.indexOf('--body-file') + 1]
  const body = bodyFile ? fs.readFileSync(bodyFile, 'utf8') : ''
  const number = ++state.nextIssueNumber
  const issue = { repo, number, title, body, state: 'open', closedAt: null, url: 'https://github.com/' + repo + '/issues/' + number, events: [] }
  state.issues.push(issue)
  save()
  log({ ok: true, repo, number, write: 'create' })
  process.stdout.write(issue.url + '\n')
  process.exit(0)
}

fail('unsupported command: ' + args.join(' '))
