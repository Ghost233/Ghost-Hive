#!/usr/bin/env node
// Loopback fake gh for the Ghost-Hive T45 inbox check. Read-only issue views plus
// the account check; issue #18 state flips via HIVE_FAKE_GH_STATE (traceable input).
const fs = require('node:fs')
const log = process.env.HIVE_FAKE_GH_LOG ?? '/tmp/hive-fake-gh.jsonl'
const stateFile = process.env.HIVE_FAKE_GH_STATE ?? '/tmp/hive-fake-gh-state.json'
const args = process.argv.slice(2)
const cfg = process.env.GH_CONFIG_DIR || ''
fs.appendFileSync(log, JSON.stringify({ args, hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN), ghConfigDir: cfg }) + '\n')
if (args.includes('--show-token') || args[0] === 'auth' || (args[0] === 'issue' && args[1] !== 'view')) { process.stderr.write('write or token command forbidden'); process.exit(2) }
if (args.join(' ') === 'api --hostname github.com user --jq .login') {
  for (const login of ['alice', 'bob']) { if (cfg.endsWith('/' + login)) { process.stdout.write(login + '\n'); process.exit(0) } }
}
let state = { alpha18Closed: false }
try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch {}
const issue = (repoName) => (number, title, body, subIssues, extra) => Object.assign({
  number, title, body, state: 'OPEN', labels: [{ name: 'ready-for-agent' }],
  url: 'https://github.com/' + repoName + '/issues/' + number, author: { login: 'ghost233' },
  updatedAt: '2026-12-21T10:00:00Z', closedAt: null, parent: null, blockedBy: { nodes: [] }, subIssues: { nodes: subIssues || [] },
}, extra || {})
if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo') {
  const repoName = args[4].split('/').slice(1).join('/')
  const mk = issue(repoName)
  const n = Number(args[2])
  if (args[4] === 'github.com/acme-org/service-alpha') {
    const fixtures = {
      18: () => state.alpha18Closed
        ? mk(18, 'T45 行工单', '## 要构建什么\n收件箱行。\n\n## 验收标准\n- [ ] 真实证据展示', null, { state: 'CLOSED', updatedAt: '2026-12-22T00:30:00Z', closedAt: '2026-12-22T00:30:00Z' })
        : mk(18, 'T45 行工单', '## 要构建什么\n收件箱行。\n\n## 验收标准\n- [ ] 真实证据展示'),
      30: () => mk(30, 'T45 父单收件箱', '## 执行清单\n- [ ] #31', [{ number: 31, title: 'T45 子单收件箱', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/31' }]),
      31: () => mk(31, 'T45 子单收件箱', '子单正文'),
      40: () => mk(40, 'T45 执行行工单', '执行正文'),
    }
    if (fixtures[n]) { process.stdout.write(JSON.stringify(fixtures[n]())); process.exit(0) }
  }
  if (args[4] === 'github.com/acme-org/service-beta') {
    if (n === 7) { process.stdout.write(JSON.stringify(mk(7, 'T45 Beta 仓工单', 'Beta 正文'))); process.exit(0) }
  }
}
process.stderr.write('unexpected gh args: ' + args.join(' '))
process.exit(3)
