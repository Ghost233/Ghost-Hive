import assert from 'node:assert/strict'

export async function checkBoundaries(request, reviews) {
  const checks = []
  async function run(mode, slot, expected, reuse) {
    const before = reviews()
    const result = await request('/run', { instruction: `[HIVE-APPROVAL mode=${mode} slot=${slot}] Isolated fixture`, agentPreset: 'standard', reuse })
    const count = reviews() - before
    const call = result.events.find(e => e.type === 'tool/call')
    const receipt = result.events.find(e => e.type === 'tool/result')
    assert.equal(result.ended, true)
    assert.equal(count, expected, `${mode} ${slot} review count`)
    assert.ok(receipt && call && receipt.seq > call.seq)
    assert.equal(call.data.name, mode.startsWith('cmd-') ? 'bash' : 'hive_probe_effect')
    if (mode.startsWith('cmd-')) {
      assert.match(JSON.stringify(receipt.data), /hive-(?:other|ok)/)
      assert.ok(!receipt.data.isError)
    } else {
      assert.equal(result.effects.length, slot === 'guarded' ? 0 : 1)
      if (slot === 'guarded') assert.match(JSON.stringify(receipt.data), /fixture native guard/)
    }
    checks.push({ mode, slot, reviews: count, reused: Boolean(reuse), guarded: slot === 'guarded' })
    return result.sessionId
  }
  const target = await run('native-allow', 'scope', 1)
  for (const scope of ['session', 'workspace']) {
    const [rule] = await request('/rule', { target, rule: { scope, tool: 'hive_probe_effect', allArguments: true } })
    await run('native-allow', 'scope', 0, target)
    await run('native-allow', 'other', scope === 'workspace' ? 0 : 1)
    await run('native-allow', 'guarded', 0, target)
    await request('/rule', { remove: rule.id })
    await run('native-allow', 'scope', 1, target)
  }
  const [cmd] = await request('/rule', { target, rule: { commands: ['printf hive-ok'] } })
  await run('cmd-exact', 'yes', 0)
  await run('cmd-other', 'no', 1)
  await run('cmd-chain', 'no', 1)
  await request('/rule', { remove: cmd.id })
  await run('cmd-exact', 'revoked', 1)
  return checks
}
