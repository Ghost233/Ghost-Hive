import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readSessionEvents } from '../../../plugin/dsh-ghost-hive/lib/execution.js'
import { nativeWorkQueue } from '../../../plugin/dsh-ghost-hive/lib/reuse/executor-reuse.js'

export function queueCounts({ queue, pendingInput }) {
  const workCount = Array.isArray(queue) ? nativeWorkQueue(queue).length : null
  const contextCount = workCount === null ? null : queue.length - workCount
  return { contextCount, workCount, pendingCount: Array.isArray(pendingInput) ? pendingInput.length : null }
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
  const reviewStarts = []
  ctx.on('session/event', (session, event) => {
    if (mode !== '--live' || event?.type !== 'user/message') return
    sampleReviewStart(ctl, m.managerSessionId, session.id, event).then(sample => {
      if (!sample) return
      reviewStarts.push(sample)
      save('review-starts.json', reviewStarts)
    }).catch(() => progress('review state unavailable'))
  })
  ctx.tools.guard(exec => {
    const outside = /^(?:web_|remote_|terminal_|mcp__|cua$|schedule_|archive_|hive_(?:recover_|continue_|configure_|approve_|pause_|unbind_|archive_))/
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
      save('host-checked.json', { sessionId, repos, compaction: true, capacity: remote.capacity() })
      return
    }
    fs.writeFileSync(path.join(root, 'handoff.lock'), sessionId, { flag: 'wx' })
    progress('handoff')
    const requestId = 'initial-' + randomUUID()
    const text = '接管 fixture-org/coord#100 并开工，通知负责人。按三张业务子单制定迭代计划并按仓交接，由 Hive 自主开发、独立审查、联验、按预设交付、存档和汇报。'
    const result = await ctl.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal())
    if (result?.accepted !== true) throw Error('Handoff rejected')
    save('accepted.json', { sessionId, requestId })
    progress('accepted')
  }
  let reading = false
  async function observe() {
    if (reading) return
    reading = true
    try {
      const rows = (await ctl.list({}, signal())).items
      const events = [], summary = []
      for (const { sessionId } of rows) {
        const batch = await readSessionEvents(ctl, sessionId, signal())
        events.push(...batch.map(event => ({ ...event, sessionId })))
        const state = await ctl.state({ sessionId }, signal())
        const calls = batch.filter(e => e.type === 'tool/call').map(e => e.data.name).slice(-8)
        summary.push({ sessionId, running: state.running, ...queueCounts(state), last: batch.at(-1)?.type, seq: batch.at(-1)?.seq, calls })
      }
      fs.writeFileSync(m.nativeEventsPath + '.tmp', events.map(event => JSON.stringify(event)).join('\n') + '\n')
      fs.renameSync(m.nativeEventsPath + '.tmp', m.nativeEventsPath)
      save('observed.json', summary)
      save('capacity.json', remote.capacity())
    } finally { reading = false }
  }
  ctx.effect(() => {
    const start = setTimeout(() => prepare().catch(e => save('error.json', { message: String(e.message) })), 1800)
    const timer = setInterval(() => observe().catch(e => progress('observe ' + e.message)), 6000)
    return () => { clearInterval(timer); clearTimeout(start) }
  })
}
