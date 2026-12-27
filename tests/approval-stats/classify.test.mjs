import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyCommand, classifyToolCall, MAX_COMMAND_CHARS } from '../../plugin/dsh-ghost-hive/lib/approval-stats.js'

test('100-character command is counted, 101-character command is ignored whole', () => {
  assert.equal(MAX_COMMAND_CHARS, 100)
  const at100 = 'echo ' + 'a'.repeat(95)
  const at101 = 'echo ' + 'a'.repeat(96)
  assert.equal(at100.length, 100)
  assert.equal(at101.length, 101)
  const ok = classifyCommand(at100)
  assert.equal(ok.counted, true)
  assert.equal(ok.reason, null)
  assert.equal(ok.command, 'echo')
  assert.equal(ok.quickAddEligible, true)
  const tooLong = classifyCommand(at101)
  assert.equal(tooLong.counted, false)
  assert.equal(tooLong.reason, 'too-long')
  assert.equal(tooLong.command, null)
  assert.equal(tooLong.groupKey, null)
  // Length is measured in Unicode code points, exactly as rendered characters.
  const chinese100 = 'echo ' + '中'.repeat(95)
  const chinese101 = 'echo ' + '中'.repeat(96)
  assert.equal(chinese100.length, 100)
  assert.equal(classifyCommand(chinese100).counted, true)
  assert.equal(classifyCommand(chinese101).counted, false)
  assert.equal(classifyCommand(chinese101).reason, 'too-long')
})

test('sensitive credential material never enters statistics', () => {
  const sensitive = [
    'curl -H "Authorization: Bearer abcdefgh12345678" https://example.invalid',
    'export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'export API_KEY=sk-test-abcdefghijklmnop',
    'mysql --password=supersecret value',
    'curl --token abcdef123456 https://example.invalid',
    'git clone https://alice:secret@example.invalid/repo.git',
    'echo -----BEGIN OPENSSH PRIVATE KEY-----',
    'cat ~/.ssh/id_rsa',
    'cat .env',
    'echo ' + 'deadbeef1'.repeat(5),
  ]
  for (const raw of sensitive) {
    const result = classifyCommand(raw)
    assert.equal(result.counted, false, raw)
    assert.equal(result.reason, 'sensitive', raw)
    assert.equal(result.command, null)
    assert.equal(JSON.stringify(result).includes('supersecret'), false)
    assert.equal(JSON.stringify(result).includes('abcdefgh'), false)
  }
  assert.equal(classifyCommand('git status --short').counted, true)
  assert.equal(classifyCommand('echo hello').counted, true)
})

test('commands are grouped by command and subcommand without exposing argument values', () => {
  const status = classifyCommand('git status --short')
  assert.equal(status.command, 'git')
  assert.equal(status.subcommand, 'status')
  assert.equal(status.groupKey, 'git status')
  assert.equal(status.shape, 'git status --short')
  const commit = classifyCommand('git commit -m private message')
  assert.equal(commit.groupKey, 'git commit')
  assert.equal(commit.shape, 'git commit -m <2 arg>')
  assert.equal(JSON.stringify(commit).includes('private'), false)
  assert.equal(JSON.stringify(commit).includes('message'), false)
  const npmRun = classifyCommand('npm run test --silent')
  assert.equal(npmRun.command, 'npm')
  assert.equal(npmRun.subcommand, 'run')
  assert.equal(npmRun.groupKey, 'npm run')
  const echo = classifyCommand('echo a b c')
  assert.equal(echo.command, 'echo')
  assert.equal(echo.subcommand, null)
  assert.equal(echo.groupKey, 'echo')
  assert.equal(echo.shape, 'echo <3 arg>')
  assert.equal(JSON.stringify(echo).includes('a b c'), false)
})

test('compound, piped and ambiguous commands are counted but cannot be quick-added', () => {
  for (const raw of ['git status && rm -rf /tmp/x', 'git log | head -5', 'echo one; echo two', 'echo hi > out.txt', 'echo $(whoami)', 'echo `date`', 'FOO=bar npm test', 'sudo git status', 'bash -c "git status"', 'echo "unterminated']) {
    const result = classifyCommand(raw)
    assert.equal(result.counted, true, raw)
    assert.notEqual(result.parseStatus, 'simple', raw)
    assert.equal(result.quickAddEligible, false, raw)
    assert.ok(result.quickAddReason, raw)
  }
  // Combined forms do not widen a simple command into a quick-add candidate.
  assert.equal(classifyCommand('echo one && echo two').command, 'echo')
  assert.equal(classifyCommand('git status && other').groupKey, 'git status')
  assert.equal(classifyCommand('git status && other').quickAddReason, 'compound')
  // Unbalanced quoting is ambiguous, not silently treated as simple.
  assert.equal(classifyCommand('echo "unterminated').parseStatus, 'ambiguous')
  assert.equal(classifyCommand('echo "unterminated').quickAddReason, 'ambiguous')
})

test('shell expansion stays ambiguous and empty or non-command input is ignored', () => {
  const expanded = classifyCommand('git status $BRANCH')
  assert.equal(expanded.counted, true)
  assert.equal(expanded.parseStatus, 'ambiguous')
  assert.equal(expanded.quickAddEligible, false)
  assert.equal(classifyCommand('   ').reason, 'empty')
  assert.equal(classifyCommand('').counted, false)
  assert.equal(classifyCommand('FOO=bar').counted, false)
})

test('tool calls: bash delegates to command parser; run_code is a container and is not a command', () => {
  const bash = classifyToolCall('bash', { command: 'git status', description: 'status' })
  assert.equal(bash.counted, true)
  assert.equal(bash.kind, 'command')
  assert.equal(bash.groupKey, 'git status')
  const nested = classifyToolCall('bash', { command: 'echo hi', workdir: '/tmp' })
  assert.equal(nested.command, 'echo')
  const container = classifyToolCall('run_code', { code: 'await tools.bash({})' })
  assert.equal(container.counted, false)
  assert.equal(container.reason, 'container')
  const tool = classifyToolCall('write', { file_path: '/tmp/x', content: 'secret-value' })
  assert.equal(tool.counted, true)
  assert.equal(tool.kind, 'tool')
  assert.equal(tool.command, 'write')
  assert.equal(JSON.stringify(tool).includes('secret-value'), false)
  assert.equal(classifyToolCall('bash', {}).counted, false)
  assert.equal(classifyToolCall('bash', { command: 42 }).counted, false)
})
test('non-Bash tool arguments are sensitive-filtered without applying command-line length limits', () => {
  for (const [name, args] of [
    ['read', { file_path: '/repo/.env' }],
    ['read', { file_path: '/home/alice/.ssh/id_rsa' }],
    ['write', { file_path: '/tmp/out.txt', content: 'API_KEY=sk-test-dummy1234567890' }],
    ['edit', { file_path: '/tmp/out.txt', new_string: 'Authorization: Bearer abcdefgh12345678' }],
    ['mcp__custom__call', { password: 'plain-value' }],
    ['mcp__custom__call', { nested: { list: ['ok', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'] } }],
  ]) {
    const result = classifyToolCall(name, args)
    assert.equal(result.counted, false, name + ' ' + JSON.stringify(args))
    assert.equal(result.reason, 'sensitive', name)
  }
  const longNormal = 'x'.repeat(150)
  const writeLong = classifyToolCall('write', { file_path: '/tmp/normal.txt', content: longNormal })
  assert.equal(writeLong.counted, true)
  assert.equal(writeLong.kind, 'tool')
  assert.equal(writeLong.command, 'write')
  const readNormal = classifyToolCall('read', { file_path: '/tmp/normal.txt' })
  assert.equal(readNormal.counted, true)
  assert.equal(readNormal.command, 'read')
  assert.equal(readNormal.kind, 'tool')
})
