export function decideAcceptanceCall({ messages, textOf, tools, requestSeq }) {
  const requestIndex = messages.findLastIndex(message => message.role === 'user' && /[[]H277-|继续 Hive 调度|接管 acme[/]repo#15 并开工/.test(textOf(message.content)))
  if (requestIndex < 0) return null
  const requestText = textOf(messages[requestIndex].content)
  const scenarios = [
    { marker: '[H277-RECOVER]', tool: 'hive_recover_from_ticket', group: 'recovery', args: { reference: 'acme/repo#14', readOnly: true } },
    { marker: '接管 acme/repo#15 并开工', tool: 'hive_takeover_issue', group: 'manager', args: { reference: 'acme/repo#15', worktreeMode: 'worktree' } },
    { marker: '[H277-HANDOVER]', tool: 'hive_handover_issue', group: 'recovery', args: { reference: 'acme/repo#15', kind: 'user-designated', reason: '用户指定同机交接' } },
  ]
  const scene = scenarios.find(item => requestText.includes(item.marker))
  if (!scene) return null
  const used = new Set(messages.slice(requestIndex + 1).flatMap(message => (message.tool_calls ?? []).map(call => call.function?.name)))
  if (tools.includes(scene.tool) && !used.has(scene.tool)) {
    return { kind: 'tool_call', name: scene.tool, args: scene.args, callId: 'h277_action_' + requestSeq }
  }
  if (tools.includes('hive_tools') && !used.has('hive_tools') && !used.has(scene.tool)) {
    return { kind: 'tool_call', name: 'hive_tools', args: { group: scene.group }, callId: 'h277_tools_' + requestSeq }
  }
  return null
}

export async function checkRecovery({ api, control, fixture, hostEnv, workspace, execFileAsync, readMockLog, fs, assert, evidence }) {
  const before = await api(fixture, 'GET', '/state')
  assert.equal(before.intakes.length + before.executions.length, 0)
  const old = await api(fixture, 'POST', '/historical-session')
  const archived = await api(fixture, 'POST', '/archive-fixture-session', { sessionId: old.sessionId })
  assert.equal(archived.archived, true)
  const { sessionId } = await api(fixture, 'POST', '/historical-session')
  assert.notEqual(sessionId, old.sessionId)
  const git = async (...args) => (await execFileAsync('git', args, { cwd: workspace, env: hostEnv })).stdout.trim()
  const gitState = async () => ({
    head: await git('rev-parse', 'HEAD'), branch: await git('branch', '--show-current'),
    refs: await git('show-ref'), worktrees: await git('worktree', 'list', '--porcelain'), status: await git('status', '--porcelain'),
  })
  const gitBefore = await gitState()
  const url = 'https://github.com/acme/repo/issues/14'
  const issue = {
    number: 14, title: 'Restore checkout milestone', state: 'OPEN', locked: false, labels: [], url,
    updatedAt: '2026-12-20T10:00:00Z', author: { login: 'fixture' },
    body: ['## 背景', 'Stale artifacts caused a checkout mismatch.', '## 验收标准', '- [ ] Locate missing deployment evidence.'].join('\n'),
    comments: [{
      id: 1401, body: 'Review packaging. Screenshot missing. Verified Git commit: ' + gitBefore.head,
      user: { login: 'fixture' }, created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T10:00:00Z', html_url: url + '#issuecomment-1401',
    }],
  }
  const pull = {
    number: 140, state: 'closed', merged: true, merged_at: '2026-12-20T12:00:00Z',
    html_url: 'https://github.com/acme/repo/pull/140', title: 'Restore packaging', body: 'Closes #14',
    head: { ref: 'dev', sha: gitBefore.head, repo: { full_name: 'acme/repo' } },
    base: { ref: 'dev', repo: { full_name: 'acme/repo' } },
  }
  fs.writeFileSync(hostEnv.HIVE_277_GH_FIXTURE, JSON.stringify({ issues: { 14: issue }, pulls: [pull] }))
  const requestId = 'hive-277-recovery-once'
  const prompt = await api(control, 'POST', '/prompt', { sessionId, requestId, text: '[H277-RECOVER] 请从 acme/repo#14 只读接手，核实目标、变更原因、现场成果、缺失证据和下一步。' })
  const native = await api(fixture, 'POST', '/native-delivery-count', { sessionId, deliveryId: requestId })
  const observed = await api(control, 'GET', '/inspect/' + sessionId)
  const calls = readMockLog(hostEnv.HIVE_277_GH_LOG)
  const after = await api(fixture, 'GET', '/state')
  const recovery = observed.toolResults.filter(item => item.name === 'hive_recover_from_ticket')
  const { texts } = await api(fixture, 'POST', '/recovery-result', { sessionId })
  const readback = texts.join(String.fromCharCode(10))
  evidence.recovery = {
    archivedNativeSession: archived.archived, differentSuccessor: old.sessionId !== sessionId,
    nativeUserMessages: native.count, accepted: prompt.accepted,
    tools: observed.toolResults.map(({ name, isError }) => ({ name, isError })),
    readback: readback.replaceAll(fs.realpathSync(workspace), '<临时仓库>').replaceAll(workspace, '<临时仓库>'),
    ghRoutes: calls.map(item => item.route), writeAttempts: calls.filter(item => !item.isRead).length,
    intakeCount: after.intakes.length, executionCount: after.executions.length,
    git: { branch: gitBefore.branch, head: gitBefore.head, preserved: JSON.stringify(await gitState()) === JSON.stringify(gitBefore) },
  }
  assert.equal(native.count, 1)
  assert.deepEqual(recovery.map(item => item.isError), [false], JSON.stringify(evidence.recovery.tools))
  assert.ok(readback.includes(issue.title))
  assert.match(readback, /Stale artifacts caused a checkout mismatch/)
  assert.match(readback, /inspect-uncommitted-changes/)
  assert.match(readback, /未保存[/]缺失成果/)
  assert.match(readback, /已核实完成成果（不要重做/)
  assert.match(readback, /PR #140.*已在 GitHub 合并/)
  assert.ok(calls.some(item => item.route === 'comments'))
  assert.ok(calls.some(item => item.route === 'pulls'))
  assert.equal(evidence.recovery.writeAttempts + after.intakes.length + after.executions.length, 0)
  assert.ok(evidence.recovery.git.preserved)
}

export async function checkHandover({ api, control, fixture, hostEnv, execFileAsync, readMockLog, fs, assert, evidence, sleep }) {
  const source = JSON.parse(fs.readFileSync(hostEnv.HIVE_277_GH_FIXTURE, 'utf8'))
  source.issues[15] = { ...source.issues[14], number: 15, title: 'Same-machine worktree handover', url: 'https://github.com/acme/repo/issues/15', comments: [] }
  fs.writeFileSync(hostEnv.HIVE_277_GH_FIXTURE, JSON.stringify(source))
  const offset = readMockLog(hostEnv.HIVE_277_GH_LOG).length
  const manager = await api(fixture, 'POST', '/historical-session')
  const { sessionId } = manager
  await api(fixture, 'POST', '/setup', manager)
  const prompt = (requestId, text) => api(control, 'POST', '/prompt', { sessionId, requestId, text })
  const tools = async () => (await api(control, 'GET', '/inspect/' + sessionId)).toolResults
  await prompt('hive-277-start-setup', '接管 acme/repo#15 并开工')
  const takeover = (await tools()).filter(item => item.name === 'hive_takeover_issue')
  assert.deepEqual(takeover.map(item => item.isError), [false], JSON.stringify(takeover))
  assert.equal((await api(fixture, 'POST', '/allow-start', { sessionId })).kind, 'success')
  await api(control, 'POST', '/direct-tool-check', { sessionId, toolName: 'hive_tools', args: { group: 'lifecycle' } })
  await prompt('hive-277-resume-setup', '继续 Hive 调度')
  const getExecution = async () => (await api(fixture, 'GET', '/state')).executions.find(item => item.number === 15)
  let before = await getExecution()
  const deadline = Date.now() + 30000
  while (!before?.deliveries?.some(item => item.endSeq) && Date.now() < deadline) {
    await sleep(250)
    before = await getExecution()
  }
  assert.ok(before?.deliveries?.some(item => item.endSeq), 'Missing settled worktree dispatch')
  const primary = before.deliveries.find(item => item.endSeq)
  const originalNative = await api(fixture, 'POST', '/native-delivery-count', { sessionId: before.sessionId, deliveryId: primary.id })
  assert.equal(originalNative.count, 1)
  const intake = (await api(fixture, 'GET', '/state')).intakes.find(item => item.number === 15)
  evidence.handover = { worktreeMode: intake?.worktreeMode ?? null, primaryDeliverySettled: true, worktreeRegistered: Boolean(before.worktreePath) }
  assert.ok(before.worktreePath, JSON.stringify(evidence.handover))
  fs.writeFileSync(before.worktreePath + '/draft-fix.txt', 'Existing issue #15 work in progress.' + String.fromCharCode(10), { flag: 'wx' })
  const git = async (...args) => (await execFileAsync('git', args, { cwd: before.worktreePath, env: hostEnv })).stdout.trim()
  const snapshot = async () => ({ branch: await git('branch', '--show-current'), head: await git('rev-parse', 'HEAD'), worktrees: await git('worktree', 'list', '--porcelain'), status: await git('status', '--porcelain') })
  const gitBefore = await snapshot()
  const readPlan = async actor => {
    const loaded = await api(control, 'POST', '/direct-tool-check', { sessionId: actor, toolName: 'hive_tools', args: { group: 'records' } })
    assert.equal(loaded.isError, false, JSON.stringify(loaded.content))
    const countBefore = readMockLog(hostEnv.HIVE_277_GH_LOG).length
    const checked = await api(control, 'POST', '/direct-tool-check', { sessionId: actor, toolName: 'hive_read_issue_plan', args: { reference: 'acme/repo#15' } })
    const reason = checked.isError ? checked.content?.[0]?.text ?? String(checked.error) : null
    return { isError: checked.isError, reason: reason?.replaceAll(actor, '<执行会话>') ?? null, ghCalls: readMockLog(hostEnv.HIVE_277_GH_LOG).length - countBefore }
  }
  evidence.handover.oldBefore = await readPlan(before.sessionId)
  assert.equal(evidence.handover.oldBefore.isError, false, JSON.stringify(evidence.handover.oldBefore))
  const requestId = 'hive-277-handover-once'
  await prompt(requestId, '[H277-HANDOVER] 用户指定将 acme/repo#15 正式同机交接给新执行会话，在原工作树继续。')
  const handover = (await tools()).filter(item => item.name === 'hive_handover_issue')
  const after = await getExecution()
  const transfer = after?.handovers?.at(-1)
  const requesterNative = await api(fixture, 'POST', '/native-delivery-count', { sessionId, deliveryId: requestId })
  const successorNative = transfer ? await api(fixture, 'POST', '/native-delivery-count', { sessionId: after.sessionId, deliveryId: transfer.deliveryId }) : { count: 0 }
  const formerNative = transfer ? await api(fixture, 'POST', '/native-delivery-count', { sessionId: before.sessionId, deliveryId: transfer.deliveryId }) : { count: 0 }
  const { oldBefore } = evidence.handover
  evidence.handover = {
    ...evidence.handover, nativeUserMessages: requesterNative.count, successorMessages: successorNative.count,
    originalExecutorDispatches: originalNative.count, formerExecutorHandoverMessages: formerNative.count,
    sameExecution: before.id === after?.id, differentExecutor: before.sessionId !== after?.sessionId,
    sameWorktree: before.worktreePath === after?.worktreePath, receipt: transfer?.delivery?.outcome ?? null,
    git: { branch: gitBefore.branch, head: gitBefore.head, status: gitBefore.status,
      preserved: JSON.stringify(gitBefore) === JSON.stringify(await snapshot()),
      draftPreserved: fs.readFileSync(before.worktreePath + '/draft-fix.txt', 'utf8').trim() === 'Existing issue #15 work in progress.' },
    tools: handover.map(item => ({ name: item.name, isError: item.isError, ...(item.isError ? { content: item.contentPreview.replaceAll(fs.realpathSync(before.worktreePath), '<临时工作树>') } : {}) })),
  }
  assert.deepEqual(handover.map(item => item.isError), [false], JSON.stringify(evidence.handover.tools))
  assert.equal(requesterNative.count, 1)
  assert.equal(successorNative.count, 1)
  assert.equal(formerNative.count, 0)
  const result = evidence.handover
  assert.ok(result.sameExecution && result.differentExecutor && result.sameWorktree && result.git.preserved && result.git.draftPreserved)
  result.authorization = { oldBefore, oldAfter: await readPlan(before.sessionId), successorAfter: await readPlan(after.sessionId) }
  assert.equal(result.authorization.oldAfter.isError, true, JSON.stringify(result.authorization))
  assert.match(result.authorization.oldAfter.reason, /未绑定为.*当前/)
  assert.equal(result.authorization.oldAfter.ghCalls, 0)
  assert.equal(result.authorization.successorAfter.isError, false, JSON.stringify(result.authorization))
  assert.ok(result.authorization.successorAfter.ghCalls > 0)
  const finalCalls = readMockLog(hostEnv.HIVE_277_GH_LOG).slice(offset)
  result.ghRoutes = finalCalls.map(item => item.route)
  result.writeAttempts = finalCalls.filter(item => !item.isRead).length
  assert.equal(evidence.handover.writeAttempts, 0)
}
