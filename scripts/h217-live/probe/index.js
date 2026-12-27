import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readSessionEvents, summarizeTurns } from '../../../plugin/dsh-ghost-hive/lib/execution.js'
import { nativeWorkQueue } from '../../../plugin/dsh-ghost-hive/lib/reuse/executor-reuse.js'
import { withoutQueuedDeliveries } from '../../../plugin/dsh-ghost-hive/lib/consult.js'
import { openSupervisionSessionStore } from '../../../plugin/dsh-ghost-hive/lib/supervision-session.js'

export function queueCounts({ queue, pendingInput }) {
  const workCount = Array.isArray(queue) ? nativeWorkQueue(queue).length : null
  const contextCount = workCount === null ? null : queue.length - workCount
  return { contextCount, workCount, pendingCount: Array.isArray(pendingInput) ? pendingInput.length : null }
}

const idle = row => row.running === false && row.workCount === 0 && row.pendingCount === 0

// Native cold reads have active:false, running:false and queue:null (no readable queue);
// confirm them only for a subagent with matching parent identity and a completed last turn.
function coldSubagentIdle(row, state, itemsById) {
  if (row.origin !== 'subagent' || row.active !== false || state.active !== false || row.turnCompleted !== true || row.tailIdle !== true) return false
  if (state.queue !== null || row.workCount !== null || row.pendingCount !== 0) return false
  if (!Array.isArray(state.pendingInput) || state.pendingInput.length !== 0) return false
  const item = itemsById.get(row.sessionId)
  return Boolean(item && item.origin === 'subagent' && item.parentSessionId === row.parentSessionId)
}

export async function confirmIdle(ctl, summary, manager, current) {
  const ids = new Set(summary.map(row => row.sessionId))
  if (!manager || !ids.has(manager) || ids.size !== summary.length || !current()) return false
  const signal = AbortSignal.timeout(5000)
  const states = new Map()
  for (const row of summary) {
    if (row.running !== false || !Number.isSafeInteger(row.seq) || row.seq !== row.cursor) return false
    const state = await ctl.state({ sessionId: row.sessionId }, signal)
    if (state.running !== false || state.cursor !== row.cursor || !current()) return false
    states.set(row.sessionId, state)
  }
  const { items } = await ctl.list({}, signal)
  const itemsById = new Map(items.map(item => [item.sessionId, item]))
  if (itemsById.size !== items.length || !items.every(item => ids.delete(item.sessionId)) || ids.size !== 0) return false
  for (const row of summary) {
    if (row.origin === 'subagent') {
      const item = itemsById.get(row.sessionId)
      if (!item || item.origin !== 'subagent' || typeof row.parentSessionId !== 'string' || !row.parentSessionId
        || row.parentSessionId === row.sessionId || item.parentSessionId !== row.parentSessionId || !itemsById.has(row.parentSessionId)) return false
    }
    const state = states.get(row.sessionId)
    if (state.active === false || state.queue === null) {
      if (!coldSubagentIdle(row, state, itemsById)) return false
    } else if (!idle(row) || !idle({ running: state.running, ...queueCounts(state) })) {
      return false
    }
  }
  return current()
}

export function supervisionRecorded(events, spaceId, ledger) {
  const sent = new Map()
  for (const row of Object.values(ledger.relations)) {
    if (row.spaceId !== spaceId) continue
    for (const turn of row.turns) {
      if (!Number.isSafeInteger(turn.supervisorBaselineSeq) || !Number.isSafeInteger(turn.supervisorAfterSeq)) continue
      sent.set(turn.requestId, { target: row.sessionId, after: turn.supervisorBaselineSeq, through: turn.supervisorAfterSeq,
        matches: text => typeof text === 'string' && text.startsWith('[HIVE-SUPERVISION]\n') })
    }
  }
  return !withoutQueuedDeliveries(events, sent).some(e => e.type === 'user/message' && e.data?.source?.rpcId?.startsWith('hive:supervision:'))
}

export async function sampleReviewStart(ctl, managerSessionId, reviewerSessionId, event) {
  const message = event?.data
  if (event?.type !== 'user/message' || message?.source?.kind !== 'user' || !managerSessionId || !reviewerSessionId
    || !message.source.rpcId?.startsWith('hive-review-') || !Number.isSafeInteger(event.seq)) return
  const boundary = message.content?.[0]?.text?.split('\n', 2)[1]
  if (!boundary?.startsWith('[HIVE-REVIEW-CONTEXT ') || !boundary.endsWith(' round=1]')) return
  const state = await ctl.state({ sessionId: managerSessionId }, AbortSignal.timeout(5000))
  return { managerSessionId, reviewerSessionId, deliveryId: message.source.rpcId, seq: event.seq, sampledAt: Date.now(),
    running: state.running, cursor: state.cursor, ...queueCounts(state) }
}

export async function observeSessions(ctl, signal) {
  const rows = (await ctl.list({}, signal())).items
  const events = [], summary = [], errors = []
  for (const { sessionId, origin, parentSessionId } of rows) {
    if (origin === 'subagent' && !parentSessionId) throw Error('Missing subagent parent address')
    try {
      const batch = await readSessionEvents(ctl, sessionId, signal(), { ...(origin === 'subagent' ? { parentSessionId } : {}), strict: true })
      const state = await ctl.state({ sessionId }, signal())
      events.push(...batch.map(event => ({ ...event, sessionId })))
      const calls = batch.filter(e => e.type === 'tool/call').map(e => e.data.name).slice(-8)
      const turns = summarizeTurns(batch)
      const turnCompleted = turns.starts > 0 && turns.ends >= turns.starts && !turns.open && turns.lastEnd?.reason?.kind === 'completed'
      const tailIdle = turns.lastEnd != null && !batch.some(e => e.seq > turns.lastEnd.seq
        && (e.type === 'user/message' || (e.type === 'agent/inbox/spliced' && Array.isArray(e.data?.inserted) && e.data.inserted.length > 0)))
      summary.push({ sessionId, origin: origin ?? null, parentSessionId: parentSessionId ?? null, active: state.active ?? null, cursor: state.cursor, running: state.running, ...queueCounts(state), turnCompleted, tailIdle, last: batch.at(-1)?.type, seq: batch.at(-1)?.seq, calls })
    } catch (error) {
      errors.push({ sessionId, message: String(error?.message ?? error).slice(0, 300) })
    }
  }
  return { events, summary, errors }
}

export const name = 'live217'
export const inject = ['hiveRemote', 'workspaceRegistry', 'sessionController', 'sessions', 'permissionPresets', 'tools']
export function apply(ctx) {
  const root = process.env.H217_ROOT
  const mode = process.env.H217_MODE
  if (!/^\/tmp\/hive217-live-[A-Za-z0-9]+\/trial$/.test(root) || !['--live', '--check-host'].includes(mode)) throw Error('Expected isolated fixture')
  const m = JSON.parse(fs.readFileSync(path.join(root, 'fixture-manifest.json')))
  const remote = ctx.hiveRemote
  const ctl = ctx.sessionController
  const signal = () => AbortSignal.timeout(60000)
  const progress = label => fs.appendFileSync(path.join(root, 'steps.log'), new Date().toISOString() + ' ' + label + '\n')
  function save(name, value) {
    const file = path.join(root, name)
    fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2))
    fs.renameSync(file + '.tmp', file)
  }
  let generation = 0, accepted = false
  const stopRequested = () => mode === '--live' && accepted && fs.existsSync(path.join(root, 'stop'))
  const reviewStarts = []
  ctx.on('session/event', (session, event) => {
    generation++
    if (mode !== '--live' || event?.type !== 'user/message') return
    sampleReviewStart(ctl, m.managerSessionId, session.id, event).then(sample => {
      if (!sample) return
      reviewStarts.push(sample)
      save('review-starts.json', reviewStarts)
    }).catch(() => progress('review state unavailable'))
  })
  ctx.tools.guard(exec => {
    // Delegated children start with approval=never before the child tool guard can run.
    const outside = /^(?:subagent(?:_fork)?$|web_|remote_|terminal_|mcp__|cua$|schedule_|archive_|hive_(?:recover_|continue_|configure_|approve_|pause_|unbind_|archive_))/
    if (exec.host || exec.arguments?.sandbox_permissions || outside.test(exec.name)) return 'Outside isolated trial'
    if (exec.agent && !['read-only', 'workspace-write'].includes(ctx.permissionPresets.current(exec.agent.session))) return 'Restricted sessions only'
  })
  async function prepare() {
    progress('register')
    const { space } = await remote.createSpace('Isolated H217', true)
    m.spaceId = space.id
    const repos = ['fixture-org/coord', 'fixture-org/repo-a', 'fixture-org/repo-b']
    for (const slug of repos) {
      const dir = m.checkouts[slug]
      if (fs.realpathSync(dir) !== path.join(fs.realpathSync(root), 'workspace', slug.split('/')[1])) throw Error('Unexpected fixture workspace')
      const workspace = await ctx.workspaceRegistry.create(dir, slug)
      progress('bind ' + slug)
      if (slug === repos[0]) await remote.enableMultiRepo(space.id, workspace.id, 'dev', signal())
      else await remote.bindWorkspace(space.id, workspace.id, 'dev', undefined, signal())
    }
    const scope = { scope: 'space', id: space.id }
    const auth = remote.startAuthorizationStore
    for (const action of ['takeover', 'start', 'merge']) {
      auth.setMode(scope, 'allowlist', { action })
      for (const slug of repos) {
        if (action === 'merge' && slug === repos[0]) continue
        auth.addAllow(scope, 'github.com/' + slug + (action === 'merge' ? '@dev' : ''), { action })
      }
    }
    for (const action of ['publish', 'deploy', 'cleanup']) auth.setForbidden(scope, true, { action })
    for (const role of ['space-manager', 'repo-owner', 'execution', 'review', 'arbitration']) {
      const model = role === 'space-manager' ? 'codex/gpt-6.3-astra' : 'codex/gpt-6.2-sol'
      remote.modelSettings.setGlobal({ role, selection: { provider: 'magpie-responses', model, reasoningEffort: 'medium' } })
    }
    await remote.setCapacityDefault(2, signal())
    const { sessionId } = await remote.managerChat(space.id)
    m.managerSessionId = sessionId
    m.knownGaps = ['Awaiting observed evidence']
    save('fixture-manifest.json', m)
    if (ctx.permissionPresets.current(ctx.sessions.get(sessionId)) !== 'workspace-write') throw Error('Unexpected manager preset')
    if (typeof ctx.get('compaction')?.compactNow !== 'function') throw Error('Native compaction unavailable')
    if (mode === '--check-host') {
      if (!await observe()) throw Error('Preflight idle observation failed')
      save('host-checked.json', { sessionId, repos, compaction: true, capacity: remote.capacity() })
      fs.writeSync(3, 'C')
      return
    }
    fs.writeFileSync(path.join(root, 'handoff.lock'), sessionId, { flag: 'wx' })
    progress('handoff')
    const requestId = 'initial-' + randomUUID()
    const text = '接管 fixture-org/coord#100 并开工，通知负责人。按三张业务子单制定迭代计划并按仓交接，由 Hive 自主开发、独立审查、联验、按预设交付、存档和汇报。'
    const result = await ctl.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal())
    if (result?.accepted !== true) throw Error('Handoff rejected')
    save('accepted.json', { sessionId, requestId })
    accepted = true
    progress('accepted')
  }
  let reading = false
  async function observe() {
    if (reading) return
    reading = true
    try {
      const stopping = stopRequested(), start = generation
      const { events, summary, errors } = await observeSessions(ctl, signal)
      if (errors.length > 0) {
        save('observation-partial.json', { at: new Date().toISOString(), errors, summary, events })
        progress('observe partial ' + errors.length)
        return false
      }
      fs.writeFileSync(m.nativeEventsPath + '.tmp', events.map(event => JSON.stringify(event)).join('\n') + '\n')
      fs.renameSync(m.nativeEventsPath + '.tmp', m.nativeEventsPath)
      save('observed.json', summary)
      save('capacity.json', remote.capacity())
      fs.rmSync(path.join(root, 'observation-partial.json'), { force: true })
      if (!stopping && mode !== '--check-host') return
      if (!await confirmIdle(ctl, summary, m.managerSessionId, () => generation === start)) return false
      if (mode === '--check-host') return true
      const ledger = openSupervisionSessionStore(path.join(m.stateDir, 'supervision-sessions.json')).load()
      if (start === generation && stopRequested() && supervisionRecorded(events, m.spaceId, ledger)) {
        progress('idle after stop request')
        fs.writeSync(3, 'S')
      }
    } catch (error) {
      const file = path.join(root, 'observation-partial.json')
      if (!fs.existsSync(file)) save('observation-partial.json', { at: new Date().toISOString(), errors: [{ sessionId: null, message: String(error?.message ?? error).slice(0, 300) }] })
      throw error
    } finally { reading = false }
  }
  ctx.effect(() => {
    const start = setTimeout(() => prepare().catch(e => save('error.json', { message: String(e.message) })), 1800)
    const timer = mode === '--live' && setInterval(() => observe().catch(e => progress('observe ' + e.message)), 6000)
    return () => { clearInterval(timer); clearTimeout(start) }
  })
}
