// A native wait is actionable even while the supervision model is offline.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { matchesBinding } from '../workspace.js'

const run = promisify(execFile)
const script = ['on run argv', 'display notification (item 1 of argv) with title "Ghost Hive"', 'end run'].join('\n')
export async function desktopNotice(text) {
  if (process.platform !== 'darwin') return 'unsupported'
  // Pass the label as data, never interpolate ticket content into AppleScript.
  await run('/usr/bin/osascript', ['-e', script, '--', text], { timeout: 5000 })
  return 'submitted' // The OS does not attest to visibility or user acknowledgement.
}

export function nativeAlerts({ executionStore, intakeStore, store, svc, clock, allowed, ledger, persist, resolveRole, notice, desktop = desktopNotice }) {
  const starts = new Map()
  let chain = Promise.resolve()
  function targets() {
    const live = new Map()
    const intakes = new Map(intakeStore.listTakeovers().map(row => [row.repoKey + '#' + row.number, row]))
    for (const row of executionStore.list()) {
      const intake = intakes.get(row.issueKey)
      if (!row.sessionId || !intake || row.seats?.at(-1)?.status !== 'held' || intake.spaceId !== row.spaceId
        || intake.cancelled || intake.scope?.state === 'cancelled' || intake.issueState === 'CLOSED') continue
      live.set(row.sessionId, live.has(row.sessionId) ? null : row)
    }
    return live
  }
  function event(sessionId, event) {
    const kind = event?.type === 'approval/asked' ? 'approval' : event?.type === 'tool/call' && event.data?.name === 'ask_user_question' ? 'question' : null
    if (!kind && !['approval/decided', 'turn/end', 'tool/result', 'user/message'].includes(event?.type)) return false
    if (!kind && !starts.has(sessionId) && !ledger()?.[sessionId]) return false
    if (!sessionId || !targets().get(sessionId)) return false
    if (kind) starts.set(sessionId, { kind, seq: event.seq, at: clock() })
    else if (event.type === 'approval/decided' || event.type === 'turn/end' || event.data?.source?.kind === 'user-question-reply') starts.delete(sessionId)
    return true
  }
  async function scan(current) {
    const controller = svc('sessionController')
    if (!controller?.state || !current()) return
    const live = targets()
    const rows = ledger()
    const valid = record => current() && allowed(record.spaceId) && targets().get(record.sessionId)?.seats.at(-1).id === record.seats.at(-1).id
    for (const id of new Set([...Object.keys(rows), ...starts.keys()])) {
      if (!live.get(id)) { starts.delete(id); delete rows[id]; persist() }
    }
    for (const [id, record] of live) {
      if (!record || !valid(record)) continue
      const start = starts.get(id)
      let state
      try { state = await controller.state({ sessionId: id }, AbortSignal.timeout(4000)) } catch { continue }
      if (!valid(record) || starts.get(id) !== start || !Array.isArray(state?.pendingInput)) continue
      const kinds = state.pendingInput.map(item => typeof item === 'string' ? item : item?.kind ?? item?.type)
      const kind = ['approval', 'question'].find(key => kinds.includes(key))
      if (!kind) {
        if (rows[id]) { delete rows[id]; persist() }
        if (!start || clock() - start.at > 5000) starts.delete(id)
        continue
      }
      const now = clock(), seat = record.seats.at(-1).id
      let row = rows[id]
      if (row && row.seq == null && start && start.at - row.since < 5000 && row.kind === kind && start?.kind === kind && start.seq != null) { row.seq = start.seq; persist() }
      if (!row || row.kind !== kind || row.seat !== seat || (start?.kind === kind && start.seq !== row.seq)) {
        const prior = record.status === 'waiting-input' ? Date.parse(record.updatedAt) : NaN
        const since = start?.kind === kind ? start.at : Number.isFinite(prior) && prior <= now ? prior : now
        row = rows[id] = { sessionId: id, issueKey: record.issueKey, spaceId: record.spaceId, seat, kind, seq: start?.seq,
          since, stage: 0, sent: [], attempts: 0 }
        persist()
      }
      const minutes = Math.max(0, Math.floor((now - row.since) / 60000))
      const stage = minutes >= 5 ? 2 : 1
      const text = `${record.issueKey.replace(/^github[.]com\//, '')} · ${kind === 'approval' ? '等待权限审批' : '等待你回答'} · ${minutes ? '已等待 ' + minutes + ' 分钟' : '刚刚'}。请打开 Hive 收件箱的来源会话。`
      if (stage > row.stage || (row.desktop === 'failed' && now >= row.retryAt)) {
        if (stage > row.stage) row.attempts = 0
        row.stage = stage
        try { row.desktop = await desktop(text) } catch { row.desktop = 'failed' }
        if (!current()) return
        row.retryAt = now + Math.min(300000, 30000 * 2 ** Math.min(row.attempts++, 4))
        persist()
      }
      if (minutes < 15 || !valid(record)) continue
      const recipients = () => {
        const space = store?.getSpace?.(record.spaceId)
        const intake = intakeStore.listTakeovers().find(item => item.spaceId === record.spaceId && item.repoKey === record.repoKey && item.number === record.number)
        const repo = space && allSpaceRepos(space).find(item => repositoryKey(item) === record.repoKey)
        if (!repo || !intake) return [null]
        const roles = repo === space.coordinationRepo ? ['manager'] : intake.standalone ? ['owner'] : ['manager', 'owner']
        return roles.map(targetRole => {
          const target = resolveRole({ spaceId: record.spaceId, targetRole, targetRepoKey: record.repoKey })
          const binding = targetRole === 'manager' && space.multiRepoMode ? space.coordinationRepo : repo
          const registry = svc('workspaceRegistry')
          return target.ok && target.sessionId !== id && matchesBinding(registry, registry?.get?.(binding?.workspaceId), binding) ? target.sessionId : null
        })
      }
      const roles = recipients()
      const ids = new Set(roles.filter(Boolean))
      for (const target of ids) {
        if (row.sent.includes(target)) continue
        const canInject = () => valid(record) && starts.get(id) === start && recipients().includes(target)
        if (!canInject()) break
        const outcome = await notice({ sessionId: target, envelope: '[HIVE-REMINDER] ' + JSON.stringify({ issueKey: record.issueKey, sessionId: id, summary: text }),
          summary: text, agents: svc('agents'), sessionController: controller, canInject })
        if (!current()) return
        if (outcome.status === 'delivered') { row.sent.push(target); persist() }
      }
      const pending = roles.includes(null) || [...ids].some(target => !row.sent.includes(target))
      if (row.pending !== pending) { row.pending = pending; persist() }
    }
  }
  return { event, scan(current) { chain = chain.catch(() => {}).then(() => scan(current)); return chain },
    clear() { starts.clear() },
    list() { return Object.values(ledger()).map(({ sessionId, issueKey, spaceId, kind, since, desktop, pending, stage }) =>
      ({ sessionId, issueKey, spaceId, kind, since, desktop, pending, stage })) },
  }
}
