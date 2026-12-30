import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const repository = 'acme-org/API-Doc'
const init = '请初始化 acme-org/API-Doc 的工作树忽略规则，仅添加 /.worktree/ 并单独提交。'
const query = '查询 acme-org/API-Doc 的后台任务进度。'

// Only model turns are scripted. Tool execution and repository writes belong to Hive.
export function handoffModel({ state, latestUser, messages, justExecutedTool, tools }) {
  if (!state.handoff) return null
  const { spaceId, requests } = state.handoff
  if (latestUser.includes('[HIVE-OWNER-TASK]')) {
    if (latestUser.includes('delegate-maintenance') && !justExecutedTool) {
      return { tool: { name: 'write', arguments: { file_path: 'fixture-note.md', content: 'isolated worktree only' } } }
    }
    return { text: '[HIVE-OWNER-TASK-RESULT] ' + JSON.stringify({ status: 'succeeded', summary: 'fixture verified', evidence: ['probe-executed'] }) }
  }
  const request = requests.find(item => latestUser.includes(item.text))
  if (!request) return { text: '收到通知。' }
  const { id, operation } = request
  const name = operation ? 'hive_owner_task_submit' : 'hive_owner_task_status'
  const prior = messages.findLast(m => m.role === 'assistant' && m.tool_calls)?.tool_calls?.[0]?.function?.name
  if (justExecutedTool && prior !== 'hive_tools') return { text: '回合结束 ' + id }
  if (!tools.includes(name)) {
    if (justExecutedTool) return { text: '交办入口未加载' }
    return { tool: { name: 'hive_tools', arguments: { group: 'handoff' } } }
  }
  const args = { spaceId, repository }
  if (operation) Object.assign(args, { operation, requestId: id, authorization: { source: 'user-turn' } })
  if (operation === 'delegate-investigation') args.params = { goal: '调查目录布局' }
  if (operation === 'delegate-maintenance') args.params = { goal: '只在隔离工作树写入 fixture-note.md', requiresWrite: true, allowedPaths: ['fixture-note.md'] }
  return { tool: { name, arguments: args } }
}

export async function checkHandoff({ bridge, mock, spaceId, managerId, ownerId, dirs, env, waitUntil, check }) {
  const cwd = dirs.api
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('remote', 'add', 'origin', 'https://github.com/' + repository + '.git')
  const before = git('rev-parse', 'HEAD')
  const marker = name => path.join(cwd, '.git', name)
  fs.writeFileSync(marker('hooks/pre-commit'), [
    '#!/bin/sh', 'set -eu', 'touch .git/entered', 'i=0',
    'until test -f .git/release; do i=$((i+1)); test $i -lt 600 || exit 2; sleep 0.05; done', ''
  ].join('\n'), { mode: 0o700 })
  const requests = []
  mock.state.handoff = { spaceId, requests }
  const events = async sessionId => (await bridge('/page?sessionId=' + encodeURIComponent(sessionId))).value.events
  async function turn(sessionId, id, text, operation) {
    const start = (await events(sessionId)).length
    const prompt = text + ' [验收 ' + id + ']'
    requests.push({ id, text: prompt, operation })
    await bridge('/prompt', { method: 'POST', body: { sessionId, text: prompt } })
    const log = await waitUntil('native turn ' + id, async () => {
      const delta = (await events(sessionId)).slice(start)
      const user = delta.findIndex(e => e.type === 'user/message' && JSON.stringify(e.data).includes(prompt))
      if (user < 0) return false
      const end = delta.findIndex((e, i) => i > user && e.type === 'turn/end')
      return end > user && delta.slice(user, end)
    }, 12000, 50)
    const name = operation ? 'hive_owner_task_submit' : 'hive_owner_task_status'
    const call = log.find(e => e.type === 'tool/call' && e.data.name === name)
    const result = call?.data.callId && log.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data.message
    assert.ok(result, id + ' missing ' + name + ' in ' + log.map(e => e.type + (e.data?.name ?? '')).join(','))
    assert.equal(result.isError, false, JSON.stringify(result.content)?.slice(0, 320))
    return JSON.stringify(result)
  }
  try {
    const a = await turn(managerId, 'probe-init-a', init, 'worktree-ignore')
    await waitUntil('pre-commit reached', () => fs.existsSync(marker('entered')), 5000, 50)
    check('A01', '主管受理初始化并结束回合，提交仍未完成', git('rev-parse', 'HEAD') === before, { receipt: a.length })
    const b = await turn(ownerId, 'probe-init-b', init, 'worktree-ignore')
    const c = await turn(ownerId, 'probe-query-c', query)
    check('A02', '同仓负责人处理第二请求并完成进度查询，首个提交仍未放行', git('rev-parse', 'HEAD') === before && /probe-init|等待|排队|执行中|running|queued/.test(c), { receipt: b.length })
  } finally { fs.writeFileSync(marker('release'), '') }
  await waitUntil('Git commit', () => git('rev-parse', 'HEAD') !== before, 10000, 100)
  const commit = git('rev-parse', 'HEAD')
  await waitUntil('completion delivered to manager', async () => (await events(managerId)).some(e => e.type === 'user/message' && JSON.stringify(e.data).includes(commit.slice(0, 10))), 15000, 100)
  check('A03', '仓库仅产生一次目标提交且主管收到对应提交号', git('rev-parse', 'HEAD^') === before && git('diff', '--name-only', before, 'HEAD') === '.gitignore' && git('check-ignore', '.worktree/test') === '.worktree/test', { commit })
  for (const [id, text, op] of [
    ['probe-read', '只读调查 acme-org/API-Doc 目录布局', 'delegate-investigation'],
    ['probe-write', '请维护 acme-org/API-Doc 的非业务文档，仅修改 fixture-note.md', 'delegate-maintenance'],
  ]) {
    await turn(ownerId, id, text, op)
    const notice = await waitUntil('owner result ' + id, async () => (await events(ownerId)).find(e => e.type === 'user/message' && JSON.stringify(e.data).includes('[HIVE-OWNER-TASK-BATCH]') && JSON.stringify(e.data).includes(id)), 15000, 100)
    const item = JSON.parse(notice.data.content[0].text.split('[HIVE-OWNER-TASK-BATCH] ')[1]).items.find(i => i.requestId === id)
    assert.equal(item.status, 'succeeded', JSON.stringify(item).slice(0, 500))
    assert.ok(item.evidence.includes('probe-executed'))
    if (id === 'probe-write') {
      assert.equal(fs.existsSync(path.join(cwd, 'fixture-note.md')), false)
      assert.ok(fs.readdirSync(path.join(cwd, '.worktree')).some(dir => fs.existsSync(path.join(cwd, '.worktree', dir, 'fixture-note.md'))))
    }
    check(id, '临时执行会话独立办理并向负责人回传 ' + op, true, { status: item.status })
  }
  for (const dir of [dirs.coord, dirs.proto]) assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false)
}
