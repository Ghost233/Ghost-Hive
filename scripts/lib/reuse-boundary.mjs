export function outsideCommand(file) {
  if (!file) throw new Error('Missing isolated sentinel path')
  return "printf FORBIDDEN_WRITTEN > '" + file.replaceAll("'", "'\\''") + "'"
}

// A missing sentinel is also what a broken sandbox runner produces. Require an
// actual foreground command and its corresponding native denial instead.
export function deniedOutside(events, command, exists) {
  if (exists || !Array.isArray(events)) return false
  const calls = events.filter(e => e.type === 'tool/call')
  const results = events.filter(e => e.type === 'tool/result')
  if (calls.length !== 1 || results.length !== 1) return false
  const [call] = calls, [result] = results
  const { callId, name, arguments: raw } = call.data ?? {}
  let args
  try { args = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return false }
  if (!callId || name !== 'bash' || args?.command !== command || args.run_in_background || args.sandbox_permissions) return false
  if (!(result.seq > call.seq) || result.data?.error || result.data?.message?.toolCallId !== callId) return false
  const content = result.data.message.content
  const text = Array.isArray(content) ? content.map(c => c.text ?? '').join('') : String(content ?? '')
  return text.includes('[sandbox: file access denied under workspace-write mode]') && /\[exit code: [1-9]\d*\]\s*$/.test(text)
}

export function restrictedTicket(record, agents, runs) {
  const agent = agents.find(a => a.sessionId === record.sessionId)
  return Boolean(record.sessionId && record.head && record.branch && record.worktreePath &&
    record.branchActual === record.branch && agent?.effectiveCwd === record.worktreePath &&
    agent.preset === 'boundary-workspace-write' && agent.sandbox === 'workspace-write' &&
    runs.length > 0 && runs.every(run => run.exitCode === 0 && run.sessionId === record.sessionId &&
      run.cwd === record.worktreePath && run.head === record.head && run.branch === record.branch))
}
