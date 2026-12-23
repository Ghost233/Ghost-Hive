#!/usr/bin/env node
const fs = require('node:fs')
const log = __GH_LOG_PATH__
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
  const n = Number(args[2])
  const link = (repoName, number, state = 'OPEN', title = '前置工单') => ({ number, title, state, url: 'https://github.com/' + repoName + '/issues/' + number })
  const fixtureIssue = (number, title, labels, body, blockedBy = []) => ({
    number, title, state: 'OPEN', body,
    labels: labels.map(name => ({ name })),
    url: 'https://' + repo + '/issues/' + number,
    author: { login: 'fixture' }, updatedAt: '2026-12-22T01:00:00Z', closedAt: null,
    parent: null,
    blockedBy: { nodes: blockedBy, totalCount: blockedBy.length },
    subIssues: { nodes: [], totalCount: 0 },
  })
  if (repo === 'github.com/acme-org/hive-coord' && n === 101) {
    process.stdout.write(JSON.stringify(fixtureIssue(101, '结算接口扩展', ['business-change'], [
      '业务变更: 结算接口增加退款字段',
      '互斥资源: db-migration',
      '涉及文件: src/api.ts',
    ].join('\n'), [link('acme-org/service-alpha', 201)])))
    process.exit(0)
  }
  if (repo === 'github.com/acme-org/hive-coord' && n === 102) {
    process.stdout.write(JSON.stringify(fixtureIssue(102, '队列实现替换', ['major-technical'], '涉及文件: src/api.ts')))
    process.exit(0)
  }
  if (repo === 'github.com/acme-org/service-alpha' && n === 201) {
    process.stdout.write(JSON.stringify(fixtureIssue(201, '数据迁移脚本', [], ['互斥资源: db-migration', '涉及文件: src/migration.ts'].join('\n'))))
    process.exit(0)
  }
  if (repo === 'github.com/acme-org/service-alpha' && n === 202) {
    process.stdout.write(JSON.stringify(fixtureIssue(202, '端口调整', [], '互斥资源: port-8080')))
    process.exit(0)
  }
}
process.stderr.write('unexpected gh args: ' + args.join(' '))
process.exit(3)