// Read-only observer probe for the #224 controlled A -> B -> A repair live trial.
// Reuses h217-live/probe observation primitives and never substitutes model judgment,
// never prescribes verdicts, never forges native events, and sends at most ONE initial handoff.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { confirmIdle, observeSessions, sampleReviewStart, supervisionRecorded } from '../../h217-live/probe/index.js'
import { getHostEntry } from '../../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { inspectWorktree } from '../../../plugin/dsh-ghost-hive/lib/reuse/executor-reuse.js'
import { prepareIssueWorktree } from '../../../plugin/dsh-ghost-hive/lib/worktree.js'
import { openSupervisionSessionStore } from '../../../plugin/dsh-ghost-hive/lib/supervision-session.js'
import { TAKEOVER_TEXT, branchExists, sha256File, verifyCandidateSeed, verifyInitialCandidateDefect } from '../fixture.mjs'

export const name = 'repair217'
export const inject = ['hiveRemote', 'workspaceRegistry', 'sessionController', 'sessions', 'permissionPresets', 'tools']

function readRepairProgress(spaceId) {
  const entry = getHostEntry('dsh-ghost-hive')
  if (!entry) return { available: false, executions: [], reviews: [] }
  const executions = entry.executionStore.list().filter(r => r.spaceId === spaceId).map(r => ({
    id: r.id,
    issueKey: r.issueKey,
    status: r.status,
    sessionId: r.sessionId,
    originalSessionId: r.originalSessionId ?? null,
    branch: r.branch,
    worktreePath: r.worktreePath,
    seats: (r.seats ?? []).map(s => ({ id: s.id, status: s.status, deliveryId: s.deliveryId, acquiredAt: s.acquiredAt, releasedAt: s.releasedAt ?? null, releaseReason: s.releaseReason ?? null })),
    lastReuse: r.lastReuse ?? null,
    lastReuseFallback: r.lastReuseFallback ?? null,
    testRunCount: Array.isArray(r.testRuns) ? r.testRuns.length : 0,
  }))
  const reviews = entry.reviewStore.list().filter(r => r.spaceId === spaceId).map(r => ({
    id: r.id,
    issueKey: r.issueKey,
    status: r.status,
    executorSessionId: r.executorSessionId,
    activeExecutorSessionId: r.activeExecutorSessionId ?? null,
    reviewerSessionId: r.reviewer?.sessionId ?? null,
    currentCandidate: r.currentCandidate ?? null,
    rounds: (r.rounds ?? []).map(round => ({
      round: round.round,
      candidateCommit: round.candidateCommit,
      verdict: round.verdict,
      executorSessionId: round.executorSessionId,
      reviewerSessionId: round.reviewerSessionId,
      findingsCount: (round.findings ?? []).length,
      testCount: (round.tests ?? []).length,
      autoFix: round.autoFix ?? null,
    })),
    transferCount: (r.executorTransfers ?? []).length,
  }))
  return { available: true, at: new Date().toISOString(), executions, reviews }
}

export function apply(ctx) {
  const root = process.env.H217_REPAIR_ROOT
  const mode = process.env.H217_REPAIR_MODE
  if (!/^\/tmp\/hive217-repair-live-[A-Za-z0-9]+\/trial$/.test(root) || !['--live', '--check-host'].includes(mode)) {
    throw Error('Expected isolated repair217 fixture')
  }
  const m = JSON.parse(fs.readFileSync(path.join(root, 'fixture-manifest.json'), 'utf8'))
  const remote = ctx.hiveRemote
  const ctl = ctx.sessionController
  const signal = () => AbortSignal.timeout(60000)
  const progress = label => fs.appendFileSync(path.join(root, 'steps.log'), new Date().toISOString() + ' ' + label + '\n')
  function save(fileName, value) {
    const file = path.join(root, fileName)
    fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2))
    fs.renameSync(file + '.tmp', file)
  }

  let generation = 0
  let accepted = false
  const stopRequested = () => mode === '--live' && accepted && fs.existsSync(path.join(root, 'stop'))
  const reviewStarts = []

  ctx.on('session/event', (session, event) => {
    generation += 1
    if (mode !== '--live' || event?.type !== 'user/message') return
    sampleReviewStart(ctl, m.managerSessionId, session.id, event).then(sample => {
      if (!sample) return
      reviewStarts.push(sample)
      save('review-starts.json', reviewStarts)
    }).catch(() => progress('review state unavailable'))
  })

  ctx.tools.guard(exec => {
    const outside = /^(?:web_|remote_|terminal_|mcp__|cua$|schedule_|archive_|hive_(?:recover_|continue_|configure_|approve_|pause_|unbind_|archive_))/
    if (exec.host || exec.arguments?.sandbox_permissions || outside.test(exec.name)) return 'Outside isolated repair217 trial'
    if (exec.agent && !['read-only', 'workspace-write'].includes(ctx.permissionPresets.current(exec.agent.session))) {
      return 'Restricted sessions only'
    }
  })

  async function prepare() {
    progress('register')
    const { space } = await remote.createSpace('Isolated H224 Repair', true)
    m.spaceId = space.id
    const repos = ['fixture-org/coord', 'fixture-org/repo-a']
    for (const slug of repos) {
      const dir = m.checkouts[slug]
      const expected = path.join(fs.realpathSync(root), 'workspace', slug.split('/')[1])
      if (fs.realpathSync(dir) !== expected) throw Error('Unexpected fixture workspace: ' + dir)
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
    await remote.setCapacityDefault(1, signal())
    const capacitySnapshot = remote.capacity()
    if (capacitySnapshot?.settings?.defaultCapacity !== 1) throw Error('Expected single-slot defaultCapacity=1, got: ' + JSON.stringify(capacitySnapshot))
    const { sessionId } = await remote.managerChat(space.id)
    m.managerSessionId = sessionId
    save('fixture-manifest.json', m)

    const repoACheckout = m.checkouts['fixture-org/repo-a']
    const unregisteredWorktreeExists = fs.existsSync(m.taskA.expectedWorktreePath)
    const unregisteredBranchExists = branchExists(repoACheckout, m.taskA.branch)
    if (unregisteredWorktreeExists) throw Error('Unregistered Task A worktree already exists: ' + m.taskA.expectedWorktreePath)
    if (unregisteredBranchExists) throw Error('Unregistered Task A branch already exists: ' + m.taskA.branch)
    const seedCheck = verifyCandidateSeed(m.taskA.seedDir)
    if (ctx.permissionPresets.current(ctx.sessions.get(sessionId)) !== 'workspace-write') throw Error('Unexpected manager preset')
    if (typeof ctx.get('compaction')?.compactNow !== 'function') throw Error('Native compaction unavailable')

    if (mode === '--check-host') {
      const entry = getHostEntry('dsh-ghost-hive')
      if (!entry) throw Error('Production host registry entry dsh-ghost-hive unavailable')
      const spaceObj = entry.store.getSpace(space.id)
      if (!spaceObj) throw Error('Bound space not found in production store: ' + space.id)
      const ghState = JSON.parse(fs.readFileSync(m.ghStorePath, 'utf8'))
      const issueRaw = ghState.issues['fixture-org/repo-a#1']
      if (!issueRaw) throw Error('Missing fixture issue repo-a#1')
      const ref = { repoKey: 'github.com/fixture-org/repo-a', host: 'github.com', owner: 'fixture-org', repo: 'repo-a', number: 1 }
      const issue = {
        url: issueRaw.html_url,
        title: issueRaw.title,
        body: issueRaw.body,
        bodyExcerpt: issueRaw.body.slice(0, 500),
        bodyTruncated: issueRaw.body.length > 500,
        state: 'OPEN',
        labels: [],
        updatedAt: new Date().toISOString(),
      }
      // Pause capacity before formal takeOver so intakeStore's mutation hook never triggers dispatch or model calls.
      await remote.setCapacityPaused(true, signal())
      if (remote.capacity()?.settings?.paused !== true) throw Error('Failed to pause capacity for zero-model preflight')
      // Exercise real formal registration + creation + reuse + HEAD verification on this zero-model preflight trial.
      const taken = entry.intakeStore.takeOver({ space: spaceObj, ref, issue, sessionId, startRequested: true, claimMainSession: false })
      const slot = { status: 'granted', slotId: 'preflight-slot-a-1', issueKey: m.taskA.issueKey, spaceId: space.id }
      const first = await prepareIssueWorktree({
        space: spaceObj, intake: taken.record, slot, store: entry.worktreeStore, intakeStore: entry.intakeStore,
      })
      if (first.created !== true || first.prepared !== true) throw Error('Expected formal create on first prepareIssueWorktree: ' + JSON.stringify(first))
      const registered = entry.worktreeStore.getByIssue(ref.repoKey, 1)
      const expectedRepoIdentity = fs.realpathSync(path.join(repoACheckout, '.git'))
      if (!registered || registered.id !== first.record.id || registered.spaceId !== space.id || registered.repoKey !== ref.repoKey
        || registered.repoIdentity !== expectedRepoIdentity || registered.branch !== m.taskA.branch
        || registered.baseCommit !== m.taskA.baseCommit || fs.realpathSync(registered.path) !== fs.realpathSync(m.taskA.expectedWorktreePath)) {
        throw Error('Formal worktree registration mismatch: ' + JSON.stringify({ registered, expectedRepoIdentity }))
      }
      const gitEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file',
        GIT_AUTHOR_NAME: 'Hive Fixture', GIT_AUTHOR_EMAIL: 'fixture@local.invalid',
        GIT_COMMITTER_NAME: 'Hive Fixture', GIT_COMMITTER_EMAIL: 'fixture@local.invalid',
      }
      for (const name of ['normalize.mjs', 'normalize.test.mjs']) {
        const dst = path.join(first.record.path, name)
        fs.copyFileSync(path.join(m.taskA.seedDir, name), dst)
        if (sha256File(dst) !== seedCheck.digests[name]) throw Error('Copied seed digest mismatch for ' + name)
      }
      execFileSync('git', ['-C', first.record.path, 'add', 'normalize.mjs', 'normalize.test.mjs'], { env: gitEnv, stdio: 'pipe' })
      execFileSync('git', ['-C', first.record.path, 'commit', '-m', 'chore(preflight): import local candidate seed'], { env: gitEnv, stdio: 'pipe' })
      const preflightCandidateCommit = execFileSync('git', ['-C', first.record.path, 'rev-parse', 'HEAD'], { env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      if (preflightCandidateCommit === first.record.baseCommit) throw Error('Preflight candidate commit did not advance past baseCommit')
      const preflightDefectCheck = verifyInitialCandidateDefect(first.record.path)
      if (!preflightDefectCheck.baselineTestsPassed || !preflightDefectCheck.defectReproduced) {
        throw Error('Preflight candidate seed check failed inside formal worktree: ' + JSON.stringify(preflightDefectCheck))
      }
      const second = await prepareIssueWorktree({
        space: spaceObj, intake: taken.record, slot, store: entry.worktreeStore, intakeStore: entry.intakeStore,
      })
      if (second.created !== false || second.prepared !== true || second.record.id !== first.record.id) {
        throw Error('Expected formal reuse path on second prepareIssueWorktree: ' + JSON.stringify(second))
      }
      const headCheck = await inspectWorktree({
        worktreePath: second.record.path, branch: second.record.branch, candidate: preflightCandidateCommit,
      })
      if (!headCheck.ok || headCheck.head !== preflightCandidateCommit) {
        throw Error('Task A reused worktree HEAD check failed: ' + JSON.stringify(headCheck))
      }
      if (!await observe()) throw Error('Preflight idle observation failed')
      const observedSummary = JSON.parse(fs.readFileSync(path.join(root, 'observed.json'), 'utf8'))
      if (!Array.isArray(observedSummary) || observedSummary.length !== 1 || observedSummary[0].sessionId !== sessionId) {
        throw Error('Expected only idle manager session during zero-model preflight: ' + JSON.stringify(observedSummary))
      }
      save('host-checked.json', {
        scenario: 'h217-repair-live',
        worktreeFlow: 'formal-create-and-seed-import',
        sessionId,
        spaceId: space.id,
        repos,
        excludedRepos: m.excludedRepos,
        compaction: true,
        capacity: capacitySnapshot,
        capacityPausedForPreflight: true,
        observedSessionCount: observedSummary.length,
        unregisteredBeforePreflight: { worktreeExists: unregisteredWorktreeExists, branchExists: unregisteredBranchExists },
        seedCheck,
        formalWorktreePreflight: {
          created: first.created,
          reused: !second.created,
          prepared: second.prepared,
          recordId: second.record.id,
          spaceId: second.record.spaceId,
          repoKey: second.record.repoKey,
          repoIdentity: second.record.repoIdentity,
          worktreePath: second.record.path,
          branch: second.record.branch,
          baseCommit: second.record.baseCommit,
          baseRef: second.record.baseRef,
          baseSource: second.record.baseSource,
          preflightCandidateCommit,
          headCheck,
          preflightDefectCheck,
        },
        hostRegistryPresent: true,
      })
      fs.writeSync(3, 'C')
      return
    }

    fs.writeFileSync(path.join(root, 'handoff.lock'), sessionId, { flag: 'wx' })
    progress('handoff')
    const requestId = 'initial-' + randomUUID()
    const text = TAKEOVER_TEXT
    const result = await ctl.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal())
    if (result?.accepted !== true) throw Error('Handoff rejected')
    save('accepted.json', { sessionId, requestId, at: new Date().toISOString() })
    accepted = true
    progress('accepted')
  }

  let reading = false
  async function observe() {
    if (reading) return
    reading = true
    try {
      const stopping = stopRequested()
      const start = generation
      const { events, summary, errors } = await observeSessions(ctl, signal)
      if (errors.length > 0) {
        save('observation-partial.json', { at: new Date().toISOString(), errors, summary, events })
        progress('observe partial ' + errors.length)
        return false
      }
      fs.writeFileSync(m.nativeEventsPath + '.tmp', events.map(e => JSON.stringify(e)).join('\n') + '\n')
      fs.renameSync(m.nativeEventsPath + '.tmp', m.nativeEventsPath)
      save('observed.json', summary)
      save('capacity.json', remote.capacity())
      save('repair-progress.json', readRepairProgress(m.spaceId))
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
    } finally {
      reading = false
    }
  }

  ctx.effect(() => {
    const start = setTimeout(() => prepare().catch(e => save('error.json', { message: String(e?.message ?? e) })), 1800)
    const timer = mode === '--live' && setInterval(() => observe().catch(e => progress('observe ' + e.message)), 6000)
    return () => { clearInterval(timer); clearTimeout(start) }
  })
}
