import fs from 'node:fs'

const args = process.argv.slice(2)
const base = 'repos/acme/repo'
const fixture = JSON.parse(fs.readFileSync(process.env.HIVE_277_GH_FIXTURE, 'utf8'))
const methodFlag = args.findIndex(arg => arg === '--method' || arg === '-X')
const inlineMethod = args.find(arg => arg.startsWith('--method=') || arg.startsWith('-X') && arg.length > 2)
const method = methodFlag >= 0 ? args[methodFlag + 1] : inlineMethod?.replace(/^(--method=|-X)/, '') ?? 'GET'
const field = args.some(arg => /^(-[fF]|--(field|raw-field|input)(=|$))/.test(arg))
const endpoint = args.find(arg => arg === 'user' || arg.startsWith(base + '/'))
const isRead = !field && method === 'GET' && (args[0] === 'api' || args.slice(0, 2).join(' ') === 'issue view')
const number = Number(args[0] === 'issue' ? args[2] : endpoint?.split('/')[4]?.split('?')[0])
const route = args[0] === 'issue' ? 'issue-view' : endpoint === 'user' ? 'user' : endpoint?.includes('/comments') ? 'comments' : endpoint?.includes('/pulls') ? 'pulls' : 'issue-api'
fs.appendFileSync(process.env.HIVE_277_GH_LOG, JSON.stringify({ route, number: number || null, isRead }) + '\n')
if (!isRead) {
  console.error('Fixture rejected a write or unsupported command')
  process.exit(2)
}

const issue = fixture.issues[number]
if (route === 'user') console.log(args.includes('--jq') ? 'fixture' : JSON.stringify({ login: 'fixture' }))
else if (route === 'pulls') {
  const id = Number(endpoint.split('/')[4])
  const payload = id ? fixture.pulls.find(pull => pull.number === id) : fixture.pulls
  if (!payload) process.exit(2)
  console.log(JSON.stringify(payload))
}
else if (route === 'comments' && issue) console.log(JSON.stringify([issue.comments]))
else if (route === 'issue-view' && issue) console.log(JSON.stringify(issue))
else if (route === 'issue-api' && issue) console.log(JSON.stringify({ ...issue, state: issue.state.toLowerCase(), html_url: issue.url, comments: issue.comments.length }))
else {
  console.error('Fixture does not have this issue route')
  process.exitCode = 2
}
