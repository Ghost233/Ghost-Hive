#!/usr/bin/env node
const fs = require('node:fs')
const log = __GH_LOG_PATH__
const args = process.argv.slice(2)
const cfg = process.env.GH_CONFIG_DIR || ''
const threadPath = process.env.GH_FIXTURE_THREAD || ''
const readThread = () => threadPath ? JSON.parse(fs.readFileSync(threadPath, 'utf8')) : { comments: [] }
fs.appendFileSync(log, JSON.stringify({
  args,
  hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN),
  ghConfigDir: cfg,
}) + '\n')
if (args.includes('--show-token') || args[0] === 'auth' || (args[0] === 'issue' && !['view', 'comment'].includes(args[1]))) {
  process.stderr.write('write or token command forbidden')
  process.exit(2)
}
if (args[0] === 'issue' && args[1] === 'comment') {
  if (!threadPath || args[2] !== '18' || args[3] !== '--repo' || args[4] !== 'github.com/acme-org/service-alpha' || args[5] !== '--body-file' || !args[6]) {
    process.stderr.write('comment target forbidden')
    process.exit(2)
  }
  const thread = readThread()
  const id = 1000 + thread.comments.length + 1
  const comment = { id, url: `https://github.com/acme-org/service-alpha/issues/18#issuecomment-${id}`, author: { login: 'alice' }, body: fs.readFileSync(args[6], 'utf8'), createdAt: new Date().toISOString() }
  thread.comments.push(comment)
  fs.writeFileSync(threadPath, JSON.stringify(thread, null, 2) + '\n')
  process.stdout.write(comment.url + '\n')
  process.exit(0)
}
if (args.join(' ') === 'api --hostname github.com user --jq .login' && cfg.endsWith('/alice')) {
  process.stdout.write('alice\n')
  process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo' && args[4] === 'github.com/acme-org/service-alpha') {
  const n = Number(args[2])
  if (args[5] === '--json' && args[6] === 'comments') {
    if (!threadPath) {
      process.stderr.write('comments fixture unavailable')
      process.exit(3)
    }
    process.stdout.write(JSON.stringify({ comments: readThread().comments }))
    process.exit(0)
  }
  if (n === 18) {
    process.stdout.write(JSON.stringify({
      number: 18,
      title: 'T15 · 总管接管单张 Issue',
      body: '## 要构建什么\n在原生主会话按完整引用接管一张 GitHub Issue，展示范围和启动条件。\n\n## 验收标准\n- [ ] 发布、标签和普通聊天不触发执行。\n- [ ] 明确开工无需二次审批，重复指定只接管一次。',
      state: 'OPEN',
      labels: [{ name: 'ready-for-agent' }],
      url: 'https://github.com/acme-org/service-alpha/issues/18',
      author: { login: 'ghost233' },
      updatedAt: '2026-12-21T10:00:00Z',
    }))
    process.exit(0)
  }
  if (n === 19) {
    process.stdout.write(JSON.stringify({
      number: 19,
      title: '条件开工验证工单',
      body: '验证条件开工不记录为正式开工意图',
      state: 'OPEN',
      labels: [],
      url: 'https://github.com/acme-org/service-alpha/issues/19',
      author: { login: 'ghost233' },
      updatedAt: '2026-12-21T10:00:00Z',
    }))
    process.exit(0)
  }
  if (n === 21) {
    process.stdout.write(JSON.stringify({
      number: 21,
      title: '已关闭的历史工单',
      body: '历史完成',
      state: 'CLOSED',
      labels: [],
      url: 'https://github.com/acme-org/service-alpha/issues/21',
      author: { login: 'ghost233' },
      updatedAt: '2026-12-20T10:00:00Z',
    }))
    process.exit(0)
  }
  if (n === 22) {
    process.stdout.write(JSON.stringify({
      number: 22,
      title: '矛盾开工语句验证工单',
      body: '验证矛盾开工语句只保留接管',
      state: 'OPEN',
      labels: [],
      url: 'https://github.com/acme-org/service-alpha/issues/22',
      author: { login: 'ghost233' },
      updatedAt: '2026-12-21T10:00:00Z',
    }))
    process.exit(0)
  }
}
process.stderr.write('unexpected gh args: ' + args.join(' '))
process.exit(3)
