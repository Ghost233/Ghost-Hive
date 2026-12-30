import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const repository = 'acme-org/API-Doc'
const init = '请初始化 acme-org/API-Doc 的工作树忽略规则，仅添加 /.worktree/ 并单独提交。'
const query = '查询 acme-org/API-Doc 的后台任务进度。'
const statusText = '只读检查 acme-org/API-Doc 的工作树忽略规则和账号状态。'
const STANDARD_OPS = new Set(['worktree-ignore', 'account-pin', 'check-status'])
const BATCH_PREFIX = '[HIVE-OWNER-TASK-BATCH] '
const RESULT_PREFIX = '[HIVE-OWNER-TASK-RESULT] '

const textOf = content => typeof content === 'string'
  ? content
  : Array.isArray(content)
    ? content.map(part => typeof part === 'string' ? part : part?.type === 'text' ? part.text ?? '' : '').join('')
    : ''

const msgContent = event => textOf(event?.data?.message?.content ?? event?.data?.content)

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  return JSON.parse(raw)
}

function parseTaskHeader(text) {
  const header = String(text ?? '').split(/\r?\n/).find(line => line.includes('[HIVE-OWNER-TASK]')) ?? String(text ?? '')
  return {
    requestId: header.match(/\brequestId=([^\s]+)/)?.[1] ?? '',
    taskId: header.match(/\btaskId=([^\s]+)/)?.[1] ?? '',
    op: header.match(/\bop=([^\s]+)/)?.[1] ?? '',
    repo: header.match(/\brepo=([^\s]+)/)?.[1] ?? '',
  }
}

function findBatchItem(log, requestId) {
  for (const event of log) {
    if (event.type !== 'user/message') continue
    const text = msgContent(event)
    const idx = text.indexOf(BATCH_PREFIX)
    if (idx < 0) continue
    const line = text.slice(idx + BATCH_PREFIX.length).split(/\r?\n/)[0].trim()
    let payload
    try { payload = JSON.parse(line) } catch { continue }
    const item = Array.isArray(payload?.items) ? payload.items.find(i => i?.requestId === requestId) : null
    if (item) return { notice: event, payload, item }
  }
  return null
}

function readLedger(stateDir) {
  if (!stateDir) return null
  const ledgerPath = path.join(stateDir, 'owner-tasks.json')
  if (!fs.existsSync(ledgerPath)) return null
  return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
}

// Only model turns are scripted. Tool execution and repository writes belong to Hive.
export function handoffModel({ state, latestUser, messages, justExecutedTool, tools }) {
  if (!state.handoff) return null
  const { spaceId, requests } = state.handoff
  if (latestUser.includes('[HIVE-OWNER-TASK]')) {
    const { taskId, requestId, op } = parseTaskHeader(latestUser)
    const taskUserIdx = messages.findLastIndex(m => m?.role === 'user' && textOf(m.content).includes('[HIVE-OWNER-TASK]'))
    const taskMessages = taskUserIdx >= 0 ? messages.slice(taskUserIdx + 1) : messages
    const calledTools = taskMessages
      .filter(m => m?.role === 'assistant' && Array.isArray(m.tool_calls))
      .flatMap(m => m.tool_calls.map(tc => tc?.function?.name))
      .filter(Boolean)
    const prior = calledTools.at(-1)
    const lastToolText = justExecutedTool ? textOf(messages.at(-1)?.content) : ''
    if (STANDARD_OPS.has(op)) {
      if (justExecutedTool && prior === 'hive_owner_task_execute') {
        let parsed = null
        try {
          const trimmed = lastToolText.trim()
          if (trimmed.startsWith('{')) parsed = JSON.parse(trimmed)
        } catch { /* rendered text output */ }
        const isToolFailure = parsed
          ? ['blocked', 'failed', 'escalated', 'unknown'].includes(parsed.status)
          : /^(?:Error\b|\[error\]|工具调用失败|执行失败|已拒绝|无权)/i.test(lastToolText.trim())
        const resultStatus = parsed && ['succeeded', 'escalated', 'blocked', 'failed'].includes(parsed.status)
          ? parsed.status
          : (isToolFailure ? 'failed' : 'succeeded')
        const evidence = ['probe-executed', 'hive_owner_task_execute:' + taskId]
        if (op) evidence.push('op:' + op)
        if (requestId) evidence.push('request:' + requestId)
        const commitMatch = lastToolText.match(/\b([0-9a-f]{40})\b/)
        if (commitMatch) evidence.push('commit:' + commitMatch[1])
        if (parsed?.verification?.ignoreStatus) evidence.push('ignore:' + parsed.verification.ignoreStatus)
        else if (lastToolText.includes('已覆盖')) evidence.push('ignore:已覆盖')
        else if (lastToolText.includes('未覆盖')) evidence.push('ignore:未覆盖')
        return {
          text: RESULT_PREFIX + JSON.stringify({
            status: resultStatus,
            summary: isToolFailure ? 'execute tool error: ' + lastToolText.trim().slice(0, 160) : 'fixture verified via hive_owner_task_execute',
            evidence,
          }),
        }
      }
      if (!tools.includes('hive_owner_task_execute')) {
        if (justExecutedTool && prior === 'hive_tools') {
          return { text: RESULT_PREFIX + JSON.stringify({ status: 'blocked', summary: 'hive_owner_task_execute unavailable after loading handoff group', evidence: ['probe-executed', 'handoff-load-failed'] }) }
        }
        return { tool: { name: 'hive_tools', arguments: { group: 'handoff' } } }
      }
      if (!taskId) {
        return { text: RESULT_PREFIX + JSON.stringify({ status: 'blocked', summary: 'missing taskId in [HIVE-OWNER-TASK] prompt', evidence: ['probe-executed'] }) }
      }
      return { tool: { name: 'hive_owner_task_execute', arguments: { taskId } } }
    }
    if ((op === 'delegate-maintenance' || latestUser.includes('delegate-maintenance')) && !justExecutedTool) {
      return { tool: { name: 'write', arguments: { file_path: 'fixture-note.md', content: 'isolated worktree only' } } }
    }
    return { text: RESULT_PREFIX + JSON.stringify({ status: 'succeeded', summary: 'fixture verified', evidence: ['probe-executed'] }) }
  }
  const request = requests.find(item => latestUser.includes(item.text))
  if (!request) return { text: '收到通知。' }
  const { id, operation, params } = request
  const name = operation ? 'hive_owner_task_submit' : 'hive_owner_task_status'
  const prior = messages.findLast(m => m.role === 'assistant' && m.tool_calls)?.tool_calls?.[0]?.function?.name
  if (justExecutedTool && prior !== 'hive_tools') return { text: '回合结束 ' + id }
  if (!tools.includes(name)) {
    if (justExecutedTool) return { text: '交办入口未加载' }
    return { tool: { name: 'hive_tools', arguments: { group: 'handoff' } } }
  }
  const args = { spaceId, repository }
  if (operation) {
    args.operation = operation
    args.requestId = id
    const isReadOnly = operation === 'check-status' || (operation === 'worktree-ignore' && params?.check === true)
    if (!isReadOnly) args.authorization = { source: 'user-turn' }
  }
  if (params) args.params = params
  if (operation === 'delegate-investigation') args.params = { goal: '调查目录布局' }
  if (operation === 'delegate-maintenance') args.params = { goal: '只在隔离工作树写入 fixture-note.md', requiresWrite: true, allowedPaths: ['fixture-note.md'] }
  return { tool: { name, arguments: args } }
}

export async function checkHandoff({ bridge, mock, spaceId, managerId, ownerId, apiWsId, stateDir, dirs, env, waitUntil, check }) {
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
  const waitBatchItem = (sessionId, requestId, timeoutMs = 20000) => waitUntil(
    'owner task batch ' + requestId,
    async () => findBatchItem(await events(sessionId), requestId),
    timeoutMs,
    100,
  )
  async function turn(sessionId, id, text, operation, params) {
    const start = (await events(sessionId)).length
    const prompt = text + ' [验收 ' + id + ']'
    requests.push({ id, text: prompt, operation, params })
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
  async function verifyStandardTaskSession({ item, expectedOp, expectedStatuses, seenSessions }) {
    assert.equal(item.source, 'delegated-session', item.requestId + ' source must be delegated-session, got ' + item.source)
    assert.ok(expectedStatuses.includes(item.status), item.requestId + ' unexpected status: ' + JSON.stringify(item).slice(0, 500))
    assert.ok(typeof item.sessionId === 'string' && item.sessionId.length > 0, item.requestId + ' missing item.sessionId')
    assert.notEqual(item.sessionId, managerId, item.requestId + ' must not execute in manager session')
    assert.notEqual(item.sessionId, ownerId, item.requestId + ' must not execute in owner session')
    assert.ok(!seenSessions.has(item.sessionId), item.requestId + ' must use a distinct native session, reused ' + item.sessionId)
    seenSessions.add(item.sessionId)

    const log = await waitUntil('task session result ' + item.requestId, async () => {
      const current = await events(item.sessionId)
      return current.some(e => e.type === 'assistant/message' && msgContent(e).includes(RESULT_PREFIX)) ? current : false
    }, 20000, 100)
    const taskMsg = log.find(e => {
      if (e.type !== 'user/message') return false
      const text = msgContent(e)
      return text.includes('[HIVE-OWNER-TASK]') && text.includes('taskId=' + item.taskId) && text.includes('requestId=' + item.requestId) && text.includes('op=' + expectedOp)
    })
    assert.ok(taskMsg, item.requestId + ' session missing [HIVE-OWNER-TASK] prompt for ' + item.taskId)

    const handoffIdx = log.findIndex(e => {
      if (e.type !== 'tool/call' || e.data?.name !== 'hive_tools') return false
      try { return parseToolArgs(e.data.arguments).group === 'handoff' } catch { return false }
    })
    assert.ok(handoffIdx >= 0, item.requestId + ' session did not call hive_tools({ group: "handoff" })')
    const handoffCall = log[handoffIdx]
    const handoffResult = handoffCall.data?.callId && log.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === handoffCall.data.callId)?.data.message
    assert.ok(handoffResult && handoffResult.isError === false, item.requestId + ' hive_tools handoff result missing or errored')

    const execIdx = log.findIndex(e => e.type === 'tool/call' && e.data?.name === 'hive_owner_task_execute')
    assert.ok(execIdx > handoffIdx, item.requestId + ' session must call hive_owner_task_execute after hive_tools handoff')
    const execCall = log[execIdx]
    const execArgs = parseToolArgs(execCall.data.arguments)
    assert.deepEqual(execArgs, { taskId: item.taskId }, item.requestId + ' hive_owner_task_execute must pass only { taskId }, got ' + JSON.stringify(execArgs))
    const execResult = execCall.data?.callId && log.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === execCall.data.callId)?.data.message
    assert.ok(execResult && execResult.isError === false, item.requestId + ' hive_owner_task_execute result missing or errored')

    const resultIdx = log.findIndex((e, i) => i > execIdx && e.type === 'assistant/message' && msgContent(e).includes(RESULT_PREFIX))
    assert.ok(resultIdx > execIdx, item.requestId + ' session missing [HIVE-OWNER-TASK-RESULT] after execute')

    const inspected = await bridge('/inspect', { method: 'POST', body: { spaceId } })
    const apiMembers = inspected.businessMembers?.[apiWsId] ?? []
    const coordMembers = inspected.coordMembers ?? []
    assert.ok(apiMembers.includes(item.sessionId), item.requestId + ' standard task session must belong to bound API workspace ' + apiWsId)
    assert.ok(!coordMembers.includes(item.sessionId), item.requestId + ' standard task session must not belong to coordination workspace')

    const ledger = readLedger(stateDir)
    const persisted = ledger?.tasks?.[item.taskId]
    assert.ok(persisted, item.requestId + ' missing persisted task ' + item.taskId)
    assert.equal(persisted.source, 'delegated-session', item.requestId + ' persisted source must be delegated-session')
    assert.equal(persisted.delegate?.sessionId, item.sessionId, item.requestId + ' persisted task.delegate.sessionId must match item.sessionId')
    return { taskId: item.taskId, sessionId: item.sessionId, status: item.status }
  }
  const seenSessions = new Set()
  try {
    const a = await turn(managerId, 'probe-init-a', init, 'worktree-ignore')
    await waitUntil('pre-commit reached', async () => {
      const task = Object.values(readLedger(stateDir)?.tasks ?? {}).find(x => x.requestId === 'probe-init-a')
      if (task?.finishedAt) {
        const log = task.delegate?.sessionId ? await events(task.delegate.sessionId) : []
        const errors = log.filter(e => e.type === 'tool/result' && e.data.message?.isError).map(e => textOf(e.data.message.content).slice(0, 240))
        throw new Error(JSON.stringify({ status: task.status, code: task.errorCode, reason: task.reason, errors }))
      }
      return fs.existsSync(marker('entered'))
    }, 20000, 50)
    check('A01', '主管受理初始化并结束回合，提交仍未完成', git('rev-parse', 'HEAD') === before, { receipt: a.length })
    const b = await turn(ownerId, 'probe-init-b', init, 'worktree-ignore')
    const c = await turn(ownerId, 'probe-query-c', query)
    check('A02', '同仓负责人处理第二请求并完成进度查询，首个提交仍未放行', git('rev-parse', 'HEAD') === before && /probe-init|等待|排队|执行中|running|queued/.test(c), { receipt: b.length })
  } finally { fs.writeFileSync(marker('release'), '') }
  await waitUntil('Git commit', () => git('rev-parse', 'HEAD') !== before, 15000, 100)
  const commit = git('rev-parse', 'HEAD')
  await waitUntil('completion delivered to manager', async () => (await events(managerId)).some(e => e.type === 'user/message' && JSON.stringify(e.data).includes(commit.slice(0, 10))), 20000, 100)
  check('A03', '仓库仅产生一次目标提交且主管收到对应提交号', git('rev-parse', 'HEAD^') === before && git('diff', '--name-only', before, 'HEAD') === '.gitignore' && git('check-ignore', '.worktree/test') === '.worktree/test', { commit })
  const { item: itemA } = await waitBatchItem(managerId, 'probe-init-a', 20000)
  const { item: itemB } = await waitBatchItem(ownerId, 'probe-init-b', 20000)
  const verifiedA = await verifyStandardTaskSession({ item: itemA, expectedOp: 'worktree-ignore', expectedStatuses: ['succeeded'], seenSessions })
  const verifiedB = await verifyStandardTaskSession({ item: itemB, expectedOp: 'worktree-ignore', expectedStatuses: ['succeeded', 'already-satisfied'], seenSessions })
  assert.equal(git('rev-parse', 'HEAD'), commit, 'probe-init-b must not create a second commit')
  check('A04', '初始化 A、B 在不同原生会话内经 handoff 调用 hive_owner_task_execute({taskId}) 完成且无重复提交', verifiedA.sessionId !== verifiedB.sessionId, { a: verifiedA, b: verifiedB })
  await turn(ownerId, 'probe-check-status', statusText, 'check-status')
  const { item: itemCheck } = await waitBatchItem(ownerId, 'probe-check-status', 20000)
  const verifiedCheck = await verifyStandardTaskSession({ item: itemCheck, expectedOp: 'check-status', expectedStatuses: ['succeeded'], seenSessions })
  assert.equal(git('rev-parse', 'HEAD'), commit, 'probe-check-status must not create any git commit')
  check('probe-check-status', '只读 check-status 在独立原生会话内经 handoff 调用 hive_owner_task_execute({taskId}) 完成且零写入', true, verifiedCheck)
  for (const [id, text, op] of [
    ['probe-read', '只读调查 acme-org/API-Doc 目录布局', 'delegate-investigation'],
    ['probe-write', '请维护 acme-org/API-Doc 的非业务文档，仅修改 fixture-note.md', 'delegate-maintenance'],
  ]) {
    await turn(ownerId, id, text, op)
    const { item } = await waitBatchItem(ownerId, id, 20000)
    assert.equal(item.source, 'delegated-session', id + ' source must be delegated-session, got ' + item.source)
    assert.equal(item.status, 'succeeded', JSON.stringify(item).slice(0, 500))
    assert.ok(typeof item.sessionId === 'string' && item.sessionId.length > 0, id + ' missing item.sessionId')
    assert.notEqual(item.sessionId, managerId, id + ' must not execute in manager session')
    assert.notEqual(item.sessionId, ownerId, id + ' must not execute in owner session')
    assert.ok(!seenSessions.has(item.sessionId), id + ' must use a distinct native session, reused ' + item.sessionId)
    seenSessions.add(item.sessionId)
    assert.ok(item.evidence.includes('probe-executed'))
    const persisted = readLedger(stateDir)?.tasks?.[item.taskId]
    assert.ok(persisted, id + ' missing persisted task ' + item.taskId)
    assert.equal(persisted.source, 'delegated-session', id + ' persisted source must be delegated-session')
    assert.equal(persisted.delegate?.sessionId, item.sessionId, id + ' persisted task.delegate.sessionId must match item.sessionId')
    if (id === 'probe-write') {
      assert.equal(fs.existsSync(path.join(cwd, 'fixture-note.md')), false)
      assert.ok(fs.readdirSync(path.join(cwd, '.worktree')).some(dir => fs.existsSync(path.join(cwd, '.worktree', dir, 'fixture-note.md'))))
    }
    check(id, '临时执行会话独立办理并向负责人回传 ' + op, true, { status: item.status, sessionId: item.sessionId })
  }
  const allTasks = Object.values(readLedger(stateDir)?.tasks ?? {})
  check('A05', '全部异步交办均为 delegated-session 且无 host-maintenance 回退', allTasks.length >= 5 && allTasks.every(t => t.source === 'delegated-session' && Boolean(t.delegate?.sessionId)), { count: allTasks.length, sources: [...new Set(allTasks.map(t => t.source))] })
  for (const dir of [dirs.coord, dirs.proto]) assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false)
}
