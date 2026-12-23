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
}if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo' && args[4] === 'github.com/acme-org/service-alpha') {
  const n = Number(args[2])
  const issue = (number, title, state, body, subIssues = []) => ({
    number, title, state, body,
    labels: state === 'OPEN' ? [{ name: 'ready-for-agent' }] : [],
    url: 'https://github.com/acme-org/service-alpha/issues/' + number,
    author: { login: 'ghost233' },
    updatedAt: '2026-12-21T10:00:00Z',
    closedAt: state === 'CLOSED' ? '2026-12-20T10:00:00Z' : null,
    parent: null,
    blockedBy: { nodes: [] },
    subIssues: { nodes: subIssues.map(num => ({
      number: num,
      title: '子单 ' + num,
      state: num === 103 ? 'CLOSED' : 'OPEN',
      url: num === 201 ? 'https://github.com/other-owner/service-beta/issues/201' : 'https://github.com/acme-org/service-alpha/issues/' + num,
    })) },
  })

  const fixtures = {
    100: issue(100, '主单 · 多子单', 'OPEN', [
      '## 执行清单',
      '- [ ] #101',
      '- [ ] https://github.com/acme-org/service-alpha/issues/102',
      '- [x] #103',
      '',
      '另见 #104 普通引用，不派发。',
    ].join('\n'), [101, 102, 201]),
    101: issue(101, '子单 101', 'OPEN', '无子单'),
    102: issue(102, '子单 102', 'OPEN', '无子单'),
    103: issue(103, '已关闭子单', 'CLOSED', '历史完成'),
    104: issue(104, '普通引用工单', 'OPEN', '不应被读取'),
    110: issue(110, '主单 · 限定子集', 'OPEN', '子集父单', [111, 112]),
    111: issue(111, '子集内子单', 'OPEN', '选中'),
    112: issue(112, '子集外子单', 'OPEN', '未选中'),
    120: issue(120, '主单 · 排除子单', 'OPEN', '排除父单', [121, 122]),
    121: issue(121, '被排除子单', 'OPEN', '排除'),
    122: issue(122, '保留子单', 'OPEN', '保留'),
    105: issue(105, '追加子单', 'OPEN', '追加进在途迭代'),
    106: issue(106, '替换子单', 'OPEN', '替换原工单'),
    107: issue(107, '讨论中的子单', 'OPEN', '不应被读取或追加'),
    113: issue(113, 'B 迭代独立子单', 'OPEN', 'B 迭代独立'),
    130: issue(130, '主单 · 跨迭代共享子单', 'OPEN', '与迭代 100 共享 101', [101, 113]),
  }
  if (fixtures[n]) {
    process.stdout.write(JSON.stringify(fixtures[n]))
    process.exit(0)
  }
}
if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo') {
  const repo = args[4]
  const n = Number(args[2])
  const link = (repoName, number, state = 'OPEN') => ({ number, title: '工单 ' + number, state, url: 'https://github.com/' + repoName + '/issues/' + number })
  const crossIssue = (number, title, state, subIssues = [], blockedBy = [], blockedTotal = blockedBy.length) => ({
    number, title, state, body: 'fixture', labels: [],
    url: 'https://' + repo + '/issues/' + number,
    author: { login: 'fixture' }, updatedAt: '2026-12-21T10:00:00Z', closedAt: null,
    parent: null,
    blockedBy: { nodes: blockedBy, totalCount: blockedTotal },
    subIssues: { nodes: subIssues, totalCount: subIssues.length },
  })
  if (repo === 'github.com/acme-org/hive-coord' && n === 300) {
    process.stdout.write(JSON.stringify(crossIssue(300, '跨仓主单', 'OPEN', [link('acme-org/service', 300), link('acme-org/service', 301)], [link('acme-org/hive-coord', 17)], 2)))
    process.exit(0)
  }
  if (repo === 'github.com/acme-org/hive-coord' && n === 310) {
    process.stdout.write(JSON.stringify(crossIssue(310, '限定子集主单', 'OPEN', [link('acme-org/service', 311), link('acme-org/service', 312)])))
    process.exit(0)
  }
  if (repo === 'github.com/acme-org/hive-coord' && n === 17) {
    process.stdout.write(JSON.stringify(crossIssue(17, '前置工单', 'OPEN')))
    process.exit(0)
  }
  if (repo === 'github.com/acme-org/service' && [300, 301, 311, 312].includes(n)) {
    process.stdout.write(JSON.stringify(crossIssue(n, '业务子单 ' + n, 'OPEN')))
    process.exit(0)
  }
}
process.stderr.write('unexpected gh args: ' + args.join(' '))
process.exit(3)
