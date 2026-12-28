import assert from 'node:assert/strict'

export async function resumeManagement(tool, id, cwd) {
  const agent = { id, session: { id, header: { id, cwd, origin: 'user' }, readEvents: async () => [
    { type: 'turn/start', seq: 1, data: { sessionId: id } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续 Hive' }] } },
  ] } }
  const exec = { agent, signal: new AbortController().signal }
  await waitForReconciliation(tool, exec)
  const result = await tool.execute({ action: 'resume' }, exec)
  assert.equal(result.lifecycle.phase, 'active')
}

export async function waitForReconciliation(tool, exec = {}) {
  // apply queues an automatic reconciliation. Wait for its receipt before resuming.
  const deadline = Date.now() + 10000
  while ((await tool.execute({ action: 'status' }, exec)).lifecycle.phase !== 'awaiting-manual-resume') {
    if (Date.now() >= deadline) assert.fail('Startup reconciliation did not finish')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
