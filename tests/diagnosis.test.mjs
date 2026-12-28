import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  openDiagnosisStore, classifyDeviation, parseDiagnosisReply, buildDiagnosisPrompt,
  resolveDiagnosisConfig, createDiagnosisService, resolveEscalationTarget, inspectDiagnosisReads,
  isRetiredBusyCorrection,
} from '../plugin/dsh-ghost-hive/lib/diagnosis.js'
import { loadRoleSkill, ROLE_SKILLS, roleSkillPrompt } from '../plugin/dsh-ghost-hive/lib/role-skills.js'
import { buildSupervisionPrompt, createSupervisionSessionService, openSupervisionSessionStore } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'

const REPO = 'github.com/acme-org/service'
const ISSUE_KEY = REPO + '#22'
const clone = value => JSON.parse(JSON.stringify(value))
const sha = file => fs.readFileSync(file, 'utf8')

const SUPERVISOR_SELECTION = { provider: 'magpie-responses', model: 'codex/gpt-6-luna' }
const DIAGNOSIS_SELECTION = { provider: 'sol-local', model: 'sol-diagnosis' }

function targetTask(root) {
  const targetPath = path.join(root, 'worktree')
  fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
  const feature = 'export function delivered() { return "REQ-001 check has no test output" }\n'
  fs.writeFileSync(path.join(targetPath, 'src/feature.js'), feature)
  const workspaceId = 'ws-target'
  const intake = {
    id: 'intake-1', spaceId: 'space-1', repoKey: REPO, number: 22,
    url: 'https://github.com/acme-org/service/issues/22', title: 'Deliver the feature',
    issueState: 'OPEN', bodyExcerpt: 'REQ-001: every delivered check must include a test.',
    bodyTruncated: false, mainSessionId: 'manager-session',
  }
  const record = {
    id: 'execution-1', spaceId: 'space-1', repoKey: REPO, number: 22, issueKey: ISSUE_KEY, status: 'running',
    seats: [{ id: 'seat-1', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z' }],
    sessions: [{ sessionId: 'exec-session', reason: 'initial', workspaceId }],
    sessionId: 'exec-session', originalSessionId: 'exec-session', worktreePath: targetPath,
    branch: 'issue/22', baseCommit: 'a'.repeat(40),
    deliveries: [{ id: 'delivery-1', sessionId: 'exec-session', status: 'accepted', endKind: null, endSeq: null }],
    compaction: { count: 0 }, tests: [], lastError: null,
  }
  const worktree = { repoKey: REPO, number: 22, path: targetPath, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
  const targetInput = {
    error: null,
    target: {
      id: ISSUE_KEY, role: 'executor', sessionId: 'exec-session', workspaceId, path: fs.realpathSync(targetPath),
      requirement: { source: intake.url, title: intake.title, text: intake.bodyExcerpt, complete: true },
      evidenceContext: { issueKey: ISSUE_KEY, progress: { status: 'running' } },
    },
  }
  return { targetPath, feature, workspaceId, intake, record, worktree, targetInput, task: { record, intake, worktree } }
}

function makeHost(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive118-unit-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const base = targetTask(root)
  const workspace = { id: base.workspaceId, path: base.targetPath, sessionIds: ['exec-session', 'exec-current', 'owner-session', 'manager-session', 'reviewer-session'] }
  let space = {
    id: 'space-1', name: 'test space', multiRepoMode: false,
    repo: { workspaceId: workspace.id, remote: { host: 'github.com', owner: 'acme-org', repo: 'service' }, owner: { id: 'owner-1', sessionId: 'owner-session' } },
    businessRepos: [],
  }
  if (options.ownerDetached === true) space.repo.owner.sessionId = 'owner-not-in-workspace'
  if (options.noOwner === true) space.repo.owner.sessionId = null
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : null }
  const agents = new Map()
  const calls = { create: [], selectModel: [], prompt: [], preset: [], injected: [], compactNow: [], rename: [] }
  let sessionCounter = 0
  const sessions = new Map([['exec-session', { id: 'exec-session', events: [{ seq: 1, type: 'turn/start', data: {} }, { seq: 2, type: 'turn/end', data: {} }] }]])
  const append = (session, type, data = {}) => { const seq = (session.events.at(-1)?.seq ?? 0) + 1; session.events.push({ seq, type, data }) }
  const addAgent = (id, status = 'idle') => {
    const agent = { id, session: { id }, status, inject(message) {
      calls.injected.push({ sessionId: id, message: clone(message) })
      if (options.injectNoop === true) return
      if (typeof options.dropInjectEvent === 'function' && options.dropInjectEvent(calls.injected.length, id, message)) return
      if (!sessions.has(id)) sessions.set(id, { id, events: [] })
      append(sessions.get(id), 'agent/inbox/spliced', { inserted: [clone(message)] })
    } }
    agents.set(id, agent)
    if (!sessions.has(id)) sessions.set(id, { id, events: [] })
    return agent
  }
  for (const id of ['exec-session', 'exec-current', 'owner-session', 'manager-session', 'reviewer-session']) addAgent(id)
  let diagnosisAttempt = 0
  let supervisorAttempt = 0
  const replyFor = (kind, attempt, request) => {
    const configured = kind === 'diagnosis' ? options.diagnosisReply : options.supervisorReply
    if (typeof configured === 'function') return configured(attempt, request)
    if (configured !== undefined) return Array.isArray(configured) ? configured[Math.min(attempt - 1, configured.length - 1)] : configured
    return kind === 'diagnosis'
      ? 'DIAGNOSIS=solution\nCAUSE=REQ-001 needs a regression test around the checkout total.\nACTION=Add an automated test for REQ-001 and rerun it.\nEVIDENCE=read src/feature.js'
      : 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=REQ-001 requires a test but src/feature.js has none.'
  }
  const controller = {
    async create(request) {
      calls.create.push(clone(request))
      const id = 'agent-' + (++sessionCounter)
      workspace.sessionIds.push(id)
      sessions.set(id, { id, events: [] })
      if (options.omitCreatedAgent !== true) addAgent(id)
      return { sessionId: id, agentPreset: request.agentPreset ?? null }
    },
    async selectModel(request) {
      calls.selectModel.push(clone(request))
      if (typeof options.selectModel === 'function') return options.selectModel(request)
      if (options.wrongDiagnosisModel === true && request.model === DIAGNOSIS_SELECTION.model) return { selected: { provider: request.provider, model: 'wrong-model' } }
      return { selected: { provider: request.provider, model: request.model } }
    },
    async events({ address: { sessionId } }) {
      const eventsFailure = typeof options.eventsFail === 'function' ? options.eventsFail({ sessionId }) : options.eventsFail
      if (eventsFailure) throw new Error('session log unavailable')
      const session = sessions.get(sessionId)
      if (!session) throw Object.assign(new Error('session not found'), { code: 'session/not-found' })
      return { records: clone(session.events).map(event => ({ type: 'event', event })), hasMore: false }
    },
    async prompt(request, signal) {
      calls.prompt.push(clone(request))
      const text = request.content?.[0]?.text ?? ''
      const kind = text.includes('[HIVE-DIAGNOSIS]') ? 'diagnosis' : text.includes('[HIVE-SUPERVISION]') ? 'supervision' : 'other'
      const session = sessions.get(request.sessionId)
      const agent = agents.get(request.sessionId)
      if (options.omitPromptReceipt !== true) {
        append(session, 'agent/inbox/spliced', { inserted: [{ id: 'prompt-' + calls.prompt.length, role: 'user', content: request.content, source: { kind: 'user', rpcId: request.requestId } }] })
      }
      if (kind === 'diagnosis') {
        diagnosisAttempt += 1
        append(session, 'turn/start')
        const failure = typeof options.diagnosisPromptError === 'function' ? options.diagnosisPromptError(diagnosisAttempt) : options.diagnosisPromptError
        if (failure) { append(session, 'turn/end'); throw failure }
        if (options.diagnosisHang === true) { if (agent) agent.status = 'running'; return { accepted: true } }
        if (options.diagnosisAcceptedFalse === true) return { accepted: false }
      }
      if (kind === 'supervision') {
        supervisorAttempt += 1
        append(session, 'turn/start')
      }
      const readMode = kind === 'diagnosis' ? (options.diagnosisReadMode ?? 'read') : (options.supervisorReadMode ?? 'read')
      if (readMode !== 'none') {
        const filePath = options.diagnosisReadPath ?? 'src/feature.js'
        const callId = 'call-' + calls.prompt.length
        append(session, 'tool/call', { callId, name: 'read', arguments: { file_path: filePath } })
        append(session, 'tool/result', { callId, message: { isError: readMode === 'error', content: [{ type: 'text', text: readMode === 'error' ? 'permission denied' : fs.readFileSync(path.join(base.targetPath, 'src/feature.js'), 'utf8') }] } })
      }
      if (kind === 'diagnosis' && typeof options.diagnosisEvidenceScript === 'function') {
        options.diagnosisEvidenceScript({ append: (type, data = {}) => append(session, type, data), attempt: diagnosisAttempt, callId: 'call-' + calls.prompt.length })
      }
      const reply = replyFor(kind, kind === 'diagnosis' ? diagnosisAttempt : supervisorAttempt, request)
      append(session, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
      append(session, 'turn/end', { reason: { kind: options.endKind ?? 'completed' } })
      return { accepted: true }
    },
    async rename(request) { calls.rename.push(clone(request)); return { title: request.title, seq: 0 } },
  }
  const permissionPresets = { set(session, preset) { calls.preset.push({ sessionId: session.id, preset }) } }
  const compaction = {
    async compactNow(agent) {
      calls.compactNow.push({ sessionId: agent.session.id })
      const session = sessions.get(agent.session.id)
      const startSeq = (session.events.at(-1)?.seq ?? 0) + 1
      session.events.push({ seq: startSeq, type: 'compaction/start', data: { compactionId: 'cmp-' + calls.compactNow.length } })
      session.events.push({ seq: startSeq + 1, type: 'compaction/summary', data: { text: 'supervisor summary' } })
      session.events.push({ seq: startSeq + 2, type: 'compaction/end', data: { compactionId: 'cmp-' + calls.compactNow.length } })
      return { compactionId: 'cmp-' + calls.compactNow.length, startSeq, summarySeq: startSeq + 1, endSeq: startSeq + 2, summary: [{ type: 'text', text: 'supervisor summary' }], shadowedSeqs: [1, 2], shadowedTokenCount: 10 }
    },
  }
  const nativeServices = { sessionController: controller, agents, sessions: { get: id => agents.get(id) ?? null }, permissionPresets, compaction, workspaceRegistry: registry }
  let latestExecution = options.latestExecution ? { ...base.record, ...options.latestExecution } : null
  if (latestExecution) for (const s of latestExecution.sessions ?? []) if (!workspace.sessionIds.includes(s.sessionId)) workspace.sessionIds.push(s.sessionId)
  if (latestExecution) addAgent(latestExecution.sessionId)
  const executionStore = {
    list: () => [latestExecution ?? base.record],
    getById: id => id === (latestExecution ?? base.record).id ? (latestExecution ?? base.record) : null,
    getByIssue: (repoKey, number) => repoKey === REPO && number === 22 ? (latestExecution ?? base.record) : null,
    update() { throw new Error('diagnosis must not mutate execution records') },
  }
  let review = options.review ?? null
  const reviewStore = { getLatestByIssue: () => review }
  const hiveStore = { getSpace: id => id === 'space-1' ? space : null }
  const diagnosisStore = openDiagnosisStore(path.join(stateDir, 'diagnoses.json'))
  const diagnosis = createDiagnosisService({
    stateDir,
    intakeStore: { listTakeovers: () => options.intakeRows ?? [base.intake] },
    executionStore,
    reviewStore,
    spaces: hiveStore,
    nativeServices,
    store: diagnosisStore,
    selection: options.selection ?? DIAGNOSIS_SELECTION,
    timeoutMs: options.timeoutMs ?? 500,
    pollMs: 2,
    now: options.now ?? (() => 1000),
    isPaused: options.isPaused,
  })
  const deviation = (findings = ['REQ-001 requires a test but src/feature.js has none.'], extra = {}) => ({
    ok: true, status: 'online', advice: 'VERDICT=deviation', findings: [], ...extra,
    native: { status: 'deviation', rawVerdict: 'deviation', findings, response: 'VERDICT=deviation', sessionId: 'supervisor-1', ...(extra.native ?? {}) },
  })
  const aligned = () => ({ ok: true, status: 'online', advice: 'VERDICT=aligned', findings: [], native: { status: 'aligned', rawVerdict: 'aligned', findings: [], response: 'VERDICT=aligned', sessionId: 'supervisor-1' } })
  return { root, stateDir, options, base, workspace, registry, agents, calls, controller, nativeServices, executionStore, reviewStore, hiveStore, diagnosisStore, diagnosis, targetInput: base.targetInput, task: base.task, deviation, aligned, addAgent, setLatestExecution: value => { latestExecution = value }, setReview: value => { review = value }, setSpace: value => { space = value } }
}

test('supervisor and Sol diagnostician use separate read-only role skills and never claim authority to write or approve', () => {
  assert.equal(ROLE_SKILLS.supervisor, 'hive-supervisor')
  assert.equal(ROLE_SKILLS.diagnostician, 'hive-sol-diagnostician')
  const supervisorSkill = loadRoleSkill('supervisor')
  const diagnosisSkill = loadRoleSkill('diagnostician')
  assert.notEqual(supervisorSkill, diagnosisSkill)
  assert.match(supervisorSkill, /只读监督/)
  assert.match(diagnosisSkill, /只读诊断/)
  const target = { id: ISSUE_KEY, role: 'executor', requirement: { source: 'intake://1', title: 'T', text: 'REQ-001', complete: true }, evidenceContext: {} }
  const supervisorPrompt = buildSupervisionPrompt({ target })
  const diagnosisPrompt = buildDiagnosisPrompt({ target, request: { id: ISSUE_KEY + '/diagnosis/1', findings: ['REQ-001 missing test'], evidenceContext: { issueKey: ISSUE_KEY } } })
  assert.ok(supervisorPrompt.includes(supervisorSkill))
  assert.ok(supervisorPrompt.includes(ROLE_SKILLS.supervisor))
  assert.ok(!supervisorPrompt.includes(ROLE_SKILLS.diagnostician))
  assert.ok(diagnosisPrompt.includes(diagnosisSkill))
  assert.ok(diagnosisPrompt.includes(ROLE_SKILLS.diagnostician))
  assert.ok(!diagnosisPrompt.includes(ROLE_SKILLS.supervisor))
  for (const prompt of [supervisorPrompt, diagnosisPrompt]) {
    assert.match(prompt, /只读/)
    assert.match(prompt, /严禁编辑|严禁修改|不得编辑|不得修改/)
    assert.match(prompt, /授权/)
    assert.match(prompt, /批准交付|审批|合入/)
  }
  assert.equal(roleSkillPrompt('diagnostician'), '[HIVE-ROLE-SKILL hive-sol-diagnostician]\n' + diagnosisSkill)
})

test('deviation classification sends ordinary single omissions to correction and complex or ineffective deviations to diagnosis', () => {
  assert.deepEqual(classifyDeviation({ findings: ['REQ-001 missing test'] }), { level: 'simple', reason: 'ordinary-omission' })
  assert.equal(classifyDeviation({ findings: ['one', 'two'] }).level, 'complex')
  assert.equal(classifyDeviation({ findings: ['one'], findingsKinds: ['fake-completion'] }).level, 'complex')
  assert.deepEqual(classifyDeviation({ findings: ['one'], priorCorrection: { status: 'delivered' } }), { level: 'complex', reason: 'correction-ineffective' })
  assert.equal(parseDiagnosisReply('DIAGNOSIS=no-solution\nCAUSE=c\nEVIDENCE=e').verdict, 'no-solution')
  assert.equal(parseDiagnosisReply('**DIAGNOSIS=solution**\nACTION=fix it\nEVIDENCE=e').verdict, 'solution')
  assert.equal(parseDiagnosisReply('looks fine').verdict, null)
})

test('a simple deviation returns to the current effective execution session once and never starts Sol', async t => {
  const f = makeHost(t, { latestExecution: { sessionId: 'exec-current', sessions: [{ sessionId: 'exec-current', reason: 'user-requested', workspaceId: 'ws-target' }] } })
  const before = sha(path.join(f.base.targetPath, 'src/feature.js'))
  const first = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  assert.equal(first.action, 'correction')
  assert.equal(first.status, 'corrected')
  assert.equal(f.calls.create.length, 0, 'simple omission must not create a Sol session')
  assert.equal(f.calls.prompt.length, 0)
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.injected[0].sessionId, 'exec-current', 'correction goes to the latest effective executor, not a stale registration')
  const text = f.calls.injected[0].message.content[0].text
  assert.match(text, /\[HIVE-DEVIATION-CORRECT/)
  assert.match(text, /REQ-001/)
  const stored = f.diagnosisStore.load().requests[first.requestId]
  assert.equal(stored.status, 'corrected')
  assert.equal(stored.correction.status, 'delivered')
  assert.equal(sha(path.join(f.base.targetPath, 'src/feature.js')), before)
})

test('diagnosis keeps the request pending if read-only permissions are unavailable or rejected', async t => {
  for (const presets of [undefined, {}, { set: () => false }, { set: async () => { throw new Error('denied') } }]) {
    const f = makeHost(t)
    f.nativeServices.permissionPresets = presets
    const result = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['REQ-001 missing test', 'REQ-002 missing error handling']), targetInput: f.targetInput })
    assert.equal(f.calls.selectModel.length, 0)
    assert.equal(f.calls.prompt.length, 0)
    assert.equal(f.calls.injected.length, 0)
    assert.equal(result.status, 'diagnosis-pending')
    assert.equal(result.reason, 'diagnosis-permission-unavailable')
    if (!presets?.set) assert.equal(f.calls.create.length, 0)
    assert.equal(f.diagnosisStore.load().requests[result.requestId].status, 'awaiting-diagnosis')
  }
})

test('independent diagnosis sends its own effort and refuses silent fallback', async t => {
  for (const drop of [false, true]) {
    const selection = { ...DIAGNOSIS_SELECTION, reasoningEffort: 'low' }
    const f = makeHost(t, { selection, selectModel: req => ({ selected: drop ? DIAGNOSIS_SELECTION : req }) })
    await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['REQ-001 missing test', 'REQ-002 missing handling']), targetInput: f.targetInput })
    assert.equal(f.calls.selectModel[0].reasoningEffort, 'low')
    assert.equal(f.calls.prompt.length, drop ? 0 : 1)
  }
})

test('a complex deviation starts independent read-only Sol, routes an actionable diagnosis to the effective executor and never edits the worktree', async t => {
  const f = makeHost(t)
  const before = sha(path.join(f.base.targetPath, 'src/feature.js'))
  const result = await f.diagnosis.observeDeviation({
    task: f.task,
    result: f.deviation(['REQ-001 missing test', 'REQ-002 error handling is absent']),
    targetInput: f.targetInput,
  })
  assert.equal(result.action, 'diagnosis')
  assert.equal(result.status, 'fix-requested')
  assert.equal(result.diagnosis.verdict, 'solution')
  assert.equal(f.calls.create.length, 1, 'exactly one independent Sol session is created')
  assert.equal(f.calls.prompt.length, 1)
  const solSession = f.calls.prompt[0].sessionId
  assert.notEqual(solSession, 'exec-session')
  assert.notEqual(solSession, 'supervisor-1')
  assert.match(f.calls.prompt[0].content[0].text, /\[HIVE-DIAGNOSIS\]/)
  assert.ok(f.calls.prompt[0].content[0].text.includes(loadRoleSkill('diagnostician')))
  assert.deepEqual(f.calls.preset.filter(item => item.sessionId === solSession), [{ sessionId: solSession, preset: 'read-only' }])
  assert.deepEqual(f.calls.selectModel, [{ sessionId: solSession, provider: DIAGNOSIS_SELECTION.provider, model: DIAGNOSIS_SELECTION.model }])
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.injected[0].sessionId, 'exec-session')
  const fixNotice = f.calls.injected[0].message.content[0].text
  assert.match(fixNotice, /\[HIVE-DIAGNOSIS-FIX/)
  assert.match(fixNotice, /ACTION|Add an automated test|REQ-001/)
  assert.equal(f.calls.injected.some(item => item.sessionId === 'owner-session' || item.sessionId === 'manager-session'), false)
  assert.equal(sha(path.join(f.base.targetPath, 'src/feature.js')), before)
  const stored = f.diagnosisStore.load().requests[result.requestId]
  assert.equal(stored.diagnosis.verdict, 'solution')
  assert.equal(stored.classification.level, 'complex')
  assert.equal(stored.route.status, 'delivered')
})

test('an ineffective correction escalates a completed no-solution diagnosis to the repository owner, not back as another correction', async t => {
  const f = makeHost(t, { diagnosisReply: 'DIAGNOSIS=no-solution\nCAUSE=Product contract is contradictory and cannot be resolved from the repository.\nEVIDENCE=read src/feature.js and REQ-001 conflicts with the requested behavior.' })
  const before = sha(path.join(f.base.targetPath, 'src/feature.js'))
  const first = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  assert.equal(first.status, 'corrected')
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.injected[0].sessionId, 'exec-session')
  const second = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  assert.equal(second.action, 'diagnosis')
  assert.equal(second.status, 'escalated')
  assert.equal(second.escalation.targetRole, 'repo-owner')
  assert.equal(second.escalation.sessionId, 'owner-session')
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.injected.length, 2, 'only the original correction and one owner escalation are injected')
  const escalation = f.calls.injected[1]
  assert.equal(escalation.sessionId, 'owner-session')
  const notice = escalation.message.content[0].text
  assert.match(notice, /\[HIVE-DIAGNOSIS-ESCALATION/)
  assert.match(notice, /no-solution|无解/)
  assert.match(notice, /Product contract is contradictory/)
  const stored = f.diagnosisStore.load().requests[second.requestId]
  assert.equal(stored.status, 'escalated')
  assert.equal(stored.classification.reason, 'correction-ineffective')
  assert.equal(stored.diagnosis.verdict, 'no-solution')
  assert.equal(stored.escalation.status, 'delivered')
  assert.equal(stored.escalation.receipt.found, true)
  assert.equal(stored.escalation.receipt.source, 'durable-log')
  assert.equal(typeof stored.escalation.receipt.seq, 'number')
  assert.equal(sha(path.join(f.base.targetPath, 'src/feature.js')), before)
  // A repeated scan never duplicates an already delivered escalation.
  const third = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  assert.equal(third.status, 'escalated')
  assert.equal(f.calls.injected.length, 2)
})

test('when the owner session is unavailable escalation falls back to the registered manager session', async t => {
  const f = makeHost(t, {
    noOwner: true,
    diagnosisReply: 'DIAGNOSIS=no-solution\nCAUSE=Cannot be determined from the worktree.\nEVIDENCE=read src/feature.js',
  })
  const out = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['one', 'two']), targetInput: f.targetInput })
  assert.equal(out.status, 'escalated')
  assert.equal(out.escalation.targetRole, 'space-manager')
  assert.equal(out.escalation.sessionId, 'manager-session')
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.injected[0].sessionId, 'manager-session')
  const managerStored = f.diagnosisStore.load().requests[out.requestId]
  assert.equal(managerStored.escalation.status, 'delivered')
  assert.equal(managerStored.escalation.receipt.found, true)
  assert.equal(managerStored.escalation.receipt.source, 'durable-log')
  const target = resolveEscalationTarget({ store: f.hiveStore, spaceId: 'space-1', repoKey: REPO, intake: f.base.intake, intakes: [f.base.intake], workspaceRegistry: f.registry })
  assert.equal(target.role, 'space-manager')
})

test('a detached owner session is never used and falls back to the manager', async t => {
  const f = makeHost(t, { ownerDetached: true })
  const target = resolveEscalationTarget({ store: f.hiveStore, spaceId: 'space-1', repoKey: REPO, intake: f.base.intake, intakes: [f.base.intake], workspaceRegistry: f.registry })
  assert.equal(target.ok, true)
  assert.equal(target.role, 'space-manager')
  assert.equal(target.sessionId, 'manager-session')
})

test('Sol outage retains the pending diagnosis request and evidence, does not escalate, then recovery escalates the same request exactly once', async t => {
  let failure = { code: 'HTTP_503', message: 'upstream unavailable' }
  const f = makeHost(t, {
    get diagnosisPromptError() { return failure },
    diagnosisReply: 'DIAGNOSIS=no-solution\nCAUSE=Cannot resolve from evidence.\nEVIDENCE=read src/feature.js',
  })
  const findings = ['REQ-001 missing test', 'REQ-002 missing error handling']
  const pending = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(findings), targetInput: f.targetInput })
  assert.equal(pending.action, 'diagnosis')
  assert.equal(pending.status, 'diagnosis-pending')
  assert.equal(pending.reason, 'diagnosis-unavailable')
  assert.equal(f.calls.injected.length, 0, 'service outage is not a completed no-solution diagnosis')
  const storedPending = f.diagnosisStore.load().requests[pending.requestId]
  assert.equal(storedPending.status, 'awaiting-diagnosis')
  assert.deepEqual(storedPending.findings, findings)
  assert.ok(storedPending.diagnosis.lastAttempt.error)
  assert.equal(storedPending.escalation, null)
  const still = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(findings), targetInput: f.targetInput })
  assert.equal(still.requestId, pending.requestId)
  assert.equal(still.status, 'diagnosis-pending')
  assert.equal(f.calls.injected.length, 0)
  failure = null
  const recovered = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(findings), targetInput: f.targetInput })
  assert.equal(recovered.requestId, pending.requestId, 'recovery continues the same pending request')
  assert.equal(recovered.status, 'escalated')
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.injected[0].sessionId, 'owner-session')
  const again = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(findings), targetInput: f.targetInput })
  assert.equal(again.status, 'escalated')
  assert.equal(f.calls.injected.length, 1, 'recovery never replays the delivered escalation')
})

test('missing Sol model configuration stays pending instead of silently using the supervisor model', async t => {
  const f = makeHost(t, { selection: {} })
  const out = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['one', 'two']), targetInput: f.targetInput })
  assert.equal(out.status, 'diagnosis-pending')
  assert.equal(out.reason, 'diagnosis-model-not-configured')
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.prompt.length, 0)
  assert.equal(f.calls.injected.length, 0)
  const stored = f.diagnosisStore.load().requests[out.requestId]
  assert.equal(stored.status, 'awaiting-diagnosis')
  assert.equal(stored.diagnosis.lastAttempt.code, 'diagnosis-model-not-configured')
  assert.deepEqual(resolveDiagnosisConfig({ supervisorProvider: 'magpie-responses', supervisorModel: 'codex/gpt-6-luna' }), { provider: '', model: '', timeoutMs: undefined })
  assert.deepEqual(resolveDiagnosisConfig({ diagnosis: { provider: 'sol-provider', model: 'sol-model', timeoutMs: 1234 } }), { provider: 'sol-provider', model: 'sol-model', timeoutMs: 1234 })
})

test('an error after a diagnosis reply must never forward a partial solution', async t => {
  const f = makeHost(t, { endKind: 'error' })
  const out = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['one', 'two']), targetInput: f.targetInput })
  assert.equal(out.status, 'diagnosis-pending')
  assert.equal(f.calls.injected.length, 0)
})

test('a Sol reply without grounded successful worktree read evidence is not escalated as a completed no-solution diagnosis', async t => {
  const f = makeHost(t, {
    diagnosisReadMode: 'none',
    diagnosisReply: 'DIAGNOSIS=no-solution\nCAUSE=Could not verify anything.\nEVIDENCE=assumed from memory',
  })
  const out = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['one', 'two']), targetInput: f.targetInput })
  assert.equal(out.status, 'diagnosis-pending')
  assert.equal(out.reason, 'diagnosis-unverified')
  assert.equal(f.calls.injected.length, 0)
  const stored = f.diagnosisStore.load().requests[out.requestId]
  assert.equal(stored.status, 'awaiting-diagnosis')
  assert.equal(stored.diagnosis.lastAttempt.verdict, 'no-solution')
  assert.equal(stored.diagnosis.lastAttempt.grounded, false)
  assert.equal(stored.escalation, null)
})

test('a read outside the target worktree and a wrong selected model or timeout never count as completed diagnosis', async t => {
  const f = makeHost(t, { diagnosisReadPath: '../outside.txt' })
  fs.writeFileSync(path.join(f.root, 'outside.txt'), 'OUTSIDE evidence\n')
  const outside = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['one', 'two']), targetInput: f.targetInput })
  assert.equal(outside.status, 'diagnosis-pending')
  assert.equal(outside.reason, 'diagnosis-path-violation')
  assert.equal(f.calls.injected.length, 0)

  const g = makeHost(t, { wrongDiagnosisModel: true })
  const wrong = await g.diagnosis.observeDeviation({ task: g.task, result: g.deviation(['one', 'two']), targetInput: g.targetInput })
  assert.equal(wrong.status, 'diagnosis-pending')
  assert.equal(wrong.reason, 'diagnosis-model-not-applied')
  assert.equal(g.calls.prompt.length, 0)
  assert.equal(g.calls.injected.length, 0)

  const h = makeHost(t, { diagnosisHang: true, timeoutMs: 30 })
  const timed = await h.diagnosis.observeDeviation({ task: h.task, result: h.deviation(['one', 'two']), targetInput: h.targetInput })
  assert.equal(timed.status, 'diagnosis-pending')
  assert.equal(timed.reason, 'diagnosis-turn-timeout')
  assert.equal(h.calls.injected.length, 0)
})

test('an active independent review withholds corrections and diagnosis; after review ends the deviation proceeds normally', async t => {
  const f = makeHost(t, { review: { status: 'in-review', id: 'review-1' } })
  const withheld = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput, review: { status: 'in-review' } })
  assert.equal(withheld.status, 'withheld')
  assert.equal(withheld.reason, 'independent-review-active')
  assert.equal(f.calls.injected.length, 0)
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.prompt.length, 0)
  assert.equal(Object.keys(f.diagnosisStore.load().requests).length, 0)
  f.setReview(null)
  const after = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput, review: null })
  assert.equal(after.status, 'corrected')
  assert.equal(f.calls.injected.length, 1)
})

test('a pending Sol request is cancelled without dispatch when the issue is closed and resolved silently when supervision later aligns', async t => {
  let failure = { code: 'HTTP_503' }
  const f = makeHost(t, { get diagnosisPromptError() { return failure } })
  const pending = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['one', 'two']), targetInput: f.targetInput })
  assert.equal(pending.status, 'diagnosis-pending')
  failure = null
  const aligned = await f.diagnosis.observeDeviation({ task: f.task, result: f.aligned(), targetInput: f.targetInput })
  assert.equal(aligned.status, 'resolved')
  assert.equal(f.diagnosisStore.load().requests[pending.requestId].status, 'resolved')
  const afterResolved = await f.diagnosis.observeDeviation({ task: f.task, result: { ok: false, status: 'unavailable', native: null }, targetInput: f.targetInput })
  assert.equal(afterResolved.status, 'skipped')
  assert.equal(f.calls.injected.length, 0)

  const closedIntake = { ...f.base.intake, issueState: 'CLOSED' }
  const g = makeHost(t, { selection: {} })
  g.task.intake = closedIntake
  const closed = await g.diagnosis.observeDeviation({ task: g.task, result: g.deviation(['one', 'two']), targetInput: g.targetInput, intake: closedIntake })
  assert.equal(closed.status, 'cancelled')
  assert.equal(closed.reason, 'task-not-active')
  assert.equal(g.calls.create.length, 0)
  assert.equal(g.calls.injected.length, 0)
})

test('the production supervision scan wires native deviation into correction and independent Sol diagnosis with the two configured models', t => runProductionPatrol(t, false))
test('a fresh native turn after an append retains the unverified turn and prompts Sol once', t => runProductionPatrol(t, true))

test('automatic patrol sends a verified deviation to Sol without a supervisor session', t => runProductionPatrol(t, false, true))

async function runProductionPatrol(t, advance, automatic = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive118-prod-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const base = targetTask(root)
  const workspace = { id: base.workspaceId, path: base.targetPath, sessionIds: ['exec-session', 'owner-session', 'manager-session'] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : null }
  const agents = new Map()
  const calls = { create: [], selectModel: [], prompt: [], preset: [], injected: [], compactNow: [] }
  let sessionCounter = 0
  const sessions = new Map([['exec-session', { id: 'exec-session', events: [{ seq: 1, type: 'turn/start', data: {} }, { seq: 2, type: 'turn/end', data: {} }] }]])
  const append = (session, type, data = {}) => { const seq = (session.events.at(-1)?.seq ?? 0) + 1; session.events.push({ seq, type, data }) }
  const addAgent = id => {
    const agent = { id, session: { id }, status: 'idle', inject(message) {
      calls.injected.push({ sessionId: id, message: clone(message) })
      if (!sessions.has(id)) sessions.set(id, { id, events: [] })
      append(sessions.get(id), 'agent/inbox/spliced', { inserted: [clone(message)] })
    } }
    agents.set(id, agent)
    if (!sessions.has(id)) sessions.set(id, { id, events: [] })
    return agent
  }
  for (const id of ['exec-session', 'owner-session', 'manager-session']) addAgent(id)
  const controller = {
    async create(request) {
      calls.create.push(clone(request))
      const id = 'prod-agent-' + (++sessionCounter)
      workspace.sessionIds.push(id)
      sessions.set(id, { id, events: [] })
      addAgent(id)
      return { sessionId: id, agentPreset: null }
    },
    async selectModel(request) { calls.selectModel.push(clone(request)); return { selected: { provider: request.provider, model: request.model } } },
    async events({ address: { sessionId } }) { const session = sessions.get(sessionId); if (!session) throw new Error('not found'); return { records: clone(session.events).map(event => ({ type: 'event', event })), hasMore: false } },
    async prompt(request) {
      calls.prompt.push(clone(request))
      const text = request.content?.[0]?.text ?? ''
      const session = sessions.get(request.sessionId)
      append(session, 'agent/inbox/spliced', { inserted: [{ id: 'prompt-' + calls.prompt.length, role: 'user', content: request.content, source: { kind: 'user', rpcId: request.requestId } }] })
      append(session, 'turn/start')
      const kind = text.includes('[HIVE-DIAGNOSIS]') ? 'diagnosis' : 'supervision'
      append(session, 'tool/call', { callId: 'call-' + calls.prompt.length, name: 'read', arguments: { file_path: 'src/feature.js' } })
      append(session, 'tool/result', { callId: 'call-' + calls.prompt.length, message: { isError: false, content: [{ type: 'text', text: fs.readFileSync(path.join(base.targetPath, 'src/feature.js'), 'utf8') }] } })
      const reply = kind === 'diagnosis'
        ? 'DIAGNOSIS=solution\nCAUSE=Missing test coverage.\nACTION=Add the REQ-001 automated test.\nEVIDENCE=read src/feature.js'
        : 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=REQ-001 requires an automated test.\nFINDING=REQ-002 requires error handling.'
      append(session, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
      append(session, 'turn/end')
      return { accepted: true }
    },
    async rename() { return { title: '', seq: 0 } },
  }
  const permissionPresets = { set(session, preset) { calls.preset.push({ sessionId: session.id, preset }) } }
  const compaction = {
    async compactNow(agent) {
      const session = sessions.get(agent.session.id)
      if (advance && calls.compactNow.length === 0) append(sessions.get('exec-session'), 'step/start')
      calls.compactNow.push(session.id)
      const startSeq = (session.events.at(-1)?.seq ?? 0) + 1
      session.events.push({ seq: startSeq, type: 'compaction/start', data: { compactionId: 'cmp-' + calls.compactNow.length } })
      session.events.push({ seq: startSeq + 1, type: 'compaction/summary', data: { text: 'summary' } })
      session.events.push({ seq: startSeq + 2, type: 'compaction/end', data: { compactionId: 'cmp-' + calls.compactNow.length } })
      return { compactionId: 'cmp-' + calls.compactNow.length, startSeq, summarySeq: startSeq + 1, endSeq: startSeq + 2, summary: [{ type: 'text', text: 'summary' }], shadowedSeqs: [1], shadowedTokenCount: 5 }
    },
  }
  const nativeServices = { sessionController: controller, agents, sessions: { get: id => agents.get(id) ?? null }, permissionPresets, compaction, workspaceRegistry: registry }
  const supervisorSessions = createSupervisionSessionService({ stateDir, services: nativeServices, store: openSupervisionSessionStore(path.join(stateDir, 'supervision-sessions.json')), selection: SUPERVISOR_SELECTION, timeoutMs: 500, pollMs: 2, now: () => 1000 })
  const space = { id: 'space-1', name: 'S', multiRepoMode: false, repo: { workspaceId: workspace.id, remote: { host: 'github.com', owner: 'acme-org', repo: 'service' }, owner: { id: 'owner-1', sessionId: 'owner-session' } }, businessRepos: [] }
  const diagnosis = createDiagnosisService({
    stateDir, intakeStore: { listTakeovers: () => [base.intake] }, executionStore: { list: () => [base.record], getByIssue: () => base.record, getById: () => base.record },
    reviewStore: { getLatestByIssue: () => null }, store: { getSpace: id => id === 'space-1' ? space : null }, nativeServices,
    selection: DIAGNOSIS_SELECTION, timeoutMs: 500, pollMs: 2, now: () => 1000,
  })
  const service = createSupervisionService({
    stateDir,
    intakeStore: { listTakeovers: () => [base.intake] },
    executionStore: { list: () => [base.record], getById: () => base.record, getByIssue: () => base.record, update() { throw new Error('no mutation') } },
    worktreeStore: { getByIssue: () => base.worktree },
    reviewStore: { getLatestByIssue: () => null },
    nativeServices: { workspaceRegistry: registry },
    supervisionSessions: supervisorSessions,
    diagnosis,
    config: { enabled: true, provider: SUPERVISOR_SELECTION.provider, model: SUPERVISOR_SELECTION.model, timeoutMs: 500 },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
    now: () => Date.parse('2026-12-21T12:00:00.000Z'),
  })
  t.after(() => service.dispose())
  if (automatic) {
    const session = sessions.get('exec-session')
    append(session, 'tool/call', { callId: 'read', name: 'read', arguments: { file_path: 'src/feature.js' } })
    append(session, 'tool/result', { callId: 'read', message: { content: fs.readFileSync(path.join(base.targetPath, 'src/feature.js'), 'utf8') } })
    nativeServices.llm = { async *stream(request) {
      assert.equal(request.model, SUPERVISOR_SELECTION.model)
      yield { type: 'text-delta', text: 'VERDICT=deviation\nEVIDENCE=1\nFINDING=REQ-001 requires an automated test.\nFINDING=REQ-002 requires error handling.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
    const scan = await service.scan('fallback')
    assert.equal(scan.checked[0].diagnosis?.status, 'fix-requested', JSON.stringify(scan.checked[0]))
    assert.equal(calls.create.length, 1)
    assert.equal(calls.prompt.length, 1)
    assert.match(calls.prompt[0].content[0].text, /HIVE-DIAGNOSIS/)
    assert.equal(calls.injected.length, 1)
    return
  }
  // Exercise the native observer's refresh contract independently of background routing.
  if (advance) {
    const observe = supervisorSessions.observe
    supervisorSessions.observe = (target, options) => observe(target, { ...options, periodic: false })
  }
  const scan = await service.scan(advance ? 'fallback' : 'manual')
  const turns = supervisorSessions.relation(scan.checked[0].native.key).turns
  assert.deepEqual(turns.map(turn => turn.status), advance ? ['unverified', 'deviation'] : ['deviation'])
  if (advance) {
    assert.equal(turns[0].reason, 'target-history-advanced-during-compaction')
    assert.notEqual(turns[0].requestId, turns[1].requestId)
    assert.equal(turns[1].targetUnchangedDuringCompaction, true)
  }
  assert.equal(calls.prompt.length, turns.length + 1)
  assert.equal(scan.checked.length, 1)
  assert.equal(scan.checked[0].status, 'online')
  assert.equal(scan.checked[0].native.status, 'deviation')
  assert.equal(scan.checked[0].diagnosis.status, 'fix-requested')
  assert.equal(calls.create.length, 2, 'one supervisor relation plus one independent Sol diagnosis session')
  const supervisorSession = scan.checked[0].native.sessionId
  const solSession = scan.checked[0].diagnosis.diagnosis.sessionId
  assert.notEqual(supervisorSession, solSession)
  assert.notEqual(supervisorSession, 'exec-session')
  assert.notEqual(solSession, 'exec-session')
  const supervisorPrompt = calls.prompt.find(item => item.sessionId === supervisorSession)
  const solPrompt = calls.prompt.find(item => item.sessionId === solSession)
  assert.ok(supervisorPrompt.content[0].text.includes(loadRoleSkill('supervisor')))
  assert.ok(!supervisorPrompt.content[0].text.includes(loadRoleSkill('diagnostician')))
  assert.ok(solPrompt.content[0].text.includes(loadRoleSkill('diagnostician')))
  assert.ok(!solPrompt.content[0].text.includes(loadRoleSkill('supervisor')))
  assert.ok(calls.preset.some(item => item.sessionId === supervisorSession && item.preset === 'read-only'))
  assert.ok(calls.preset.some(item => item.sessionId === solSession && item.preset === 'read-only'))
  assert.ok(calls.selectModel.some(item => item.sessionId === supervisorSession && item.provider === SUPERVISOR_SELECTION.provider && item.model === SUPERVISOR_SELECTION.model))
  assert.ok(calls.selectModel.some(item => item.sessionId === solSession && item.provider === DIAGNOSIS_SELECTION.provider && item.model === DIAGNOSIS_SELECTION.model))
  assert.equal(calls.injected.length, 1)
  assert.equal(calls.injected[0].sessionId, 'exec-session')
  assert.match(calls.injected[0].message.content[0].text, /\[HIVE-DIAGNOSIS-FIX/)
  assert.equal(sha(path.join(base.targetPath, 'src/feature.js')), base.feature)
}

for (const change of ['pause', 'handover', 'review']) {
  test(`correction checks ${change} again after resolving the target agent`, async t => {
    let paused = false
    const f = makeHost(t, { isPaused: () => paused })
    const get = f.agents.get.bind(f.agents)
    f.agents.get = id => {
      if (id === 'exec-session') {
        if (change === 'pause') paused = true
        if (change === 'handover') f.setLatestExecution({ ...f.base.record, sessionId: 'exec-current' })
        if (change === 'review') f.setReview({ status: 'in-review' })
      }
      return get(id)
    }
    const result = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
    assert.equal(f.calls.injected.some(call => call.sessionId === 'exec-session'), false)
    assert.equal(result.status, 'correction-pending')
  })
}

test('recovery retires a never-sent busy correction only after the same takeover has a verified close', async t => {
  let clock = 1000
  const f = makeHost(t, { now: () => clock })
  f.agents.get('exec-session').status = 'running'
  const result = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  const request = () => f.diagnosis.request(result.requestId)
  assert.equal(request().correction.error, 'session-busy')
  const before = request()
  f.agents.get('exec-session').status = 'idle'
  const intake = f.base.intake
  const closedAt = new Date(2000).toISOString()
  clock = 3000
  const target = { key: ISSUE_KEY, state: 'CLOSED', hiveCloseAcknowledged: true,
    close: { source: 'hive-receipt', receiptId: 'settle-22', eventId: '1011', closedAt } }
  const check = async () => {
    assert.deepEqual((await f.diagnosis.recoverPending()).cancelled, [])
    assert.deepEqual(request(), before)
  }
  await check()
  for (const patch of [{ key: REPO + '#23' }, { state: 'OPEN' }, { hiveCloseAcknowledged: false },
    { close: { ...target.close, source: 'hive-receipt-mismatch' } }, { close: { ...target.close, closedAt: new Date(500).toISOString() } }]) {
    intake.externalReview = { targets: [{ ...target, ...patch }] }
    await check()
  }
  intake.externalReview = { targets: [target] }
  intake.spaceId = 'another-space'
  await check()
  intake.spaceId = 'space-1'
  intake.id = 'new-takeover'
  await check()
  intake.id = 'intake-1'
  const sweep = await f.diagnosis.recoverPending()
  assert.deepEqual(sweep.cancelled, [{ issueKey: ISSUE_KEY, requestId: result.requestId, reason: 'issue-closed' }])
  assert.equal(request().status, 'cancelled')
  assert.deepEqual(request().correction, before.correction)
  const restarted = createDiagnosisService({ stateDir: f.stateDir, intakeStore: { listTakeovers: () => [intake] } })
  assert.deepEqual((await restarted.recoverPending()).cancelled, [])
  assert.deepEqual(restarted.request(result.requestId), request())
  assert.equal(f.calls.injected.length, 0)
  assert.equal(f.calls.create.length, 0)
})

const MAIN_ISSUE_KEY = 'github.com/acme-org/coord#100'

// Trial #49 shape: child intake still says OPEN with an older review, while the owning
// main issue's confirmed review round carries the child's hive-receipt close target.
async function makeMainClosedChild(t, options = {}) {
  const intakeRows = []
  let clock = Date.parse('2026-12-27T09:31:47.652Z')
  const f = makeHost(t, { intakeRows, ...options, now: options.now ?? (() => clock) })
  f.agents.get('exec-session').status = 'running'
  const child = f.base.intake
  child.parentKey = MAIN_ISSUE_KEY
  child.directParentKey = MAIN_ISSUE_KEY
  child.mainSessionId = 'main-issue-session'
  child.issueUpdatedAt = '2026-12-26T00:00:00.000Z'
  const { requestId } = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(options.findings), targetInput: f.targetInput })
  const request = () => f.diagnosis.request(requestId)
  const createdMs = Date.parse(request().createdAt)
  child.issueState = 'OPEN'
  child.issueClosedAt = null
  child.externalReview = {
    requestedKey: ISSUE_KEY, checkedAt: new Date(createdMs - 30_000).toISOString(),
    decision: 'continue', hiveCloseAcknowledged: false,
    targets: [{ key: ISSUE_KEY, state: 'OPEN', hiveCloseAcknowledged: false }],
  }
  const closeAt = new Date(createdMs + 60_000).toISOString()
  const mainIntake = {
    id: 'intake-main-100', spaceId: child.spaceId, repoKey: 'github.com/acme-org/coord', number: 100,
    issueState: 'OPEN', mainSessionId: child.mainSessionId,
    createdAt: new Date(createdMs - 149_000).toISOString(),
    takeover: { state: 'taken-over', takenOverAt: new Date(createdMs - 149_000).toISOString(), sessionId: child.mainSessionId },
    externalReview: {
      requestedKey: MAIN_ISSUE_KEY, checkedAt: new Date(createdMs + 120_000).toISOString(),
      decision: 'continue', hiveCloseAcknowledged: true,
      targets: [
        { key: ISSUE_KEY, state: 'CLOSED', hiveCloseAcknowledged: true,
          close: { source: 'hive-receipt', receiptId: 'settle-22', eventId: '1009', closedAt: closeAt } },
        { key: MAIN_ISSUE_KEY, state: 'CLOSED', hiveCloseAcknowledged: true,
          close: { source: 'hive-receipt', receiptId: 'settle-100', eventId: '1010', closedAt: closeAt } },
      ],
    },
  }
  intakeRows.push(child, mainIntake)
  f.agents.get('exec-session').status = 'idle'
  clock = Date.parse(mainIntake.externalReview.checkedAt) + 19_000
  return { f, child, mainIntake, intakeRows, requestId, request, getClock: () => clock, setClock: ms => { clock = ms } }
}

test('main close receipt path rejects main re-takeover, newer open child state, future review, and replaced session identity', async t => {
  const asRetired = (request, mainIntake) => ({
    ...request(), status: 'cancelled', cancelReason: 'issue-closed', cancelledAt: mainIntake.externalReview.checkedAt,
  })
  // Baseline sanity on an untouched fixture with the same clock.
  {
    const base = await makeMainClosedChild(t)
    assert.deepEqual((await base.f.diagnosis.recoverPending()).cancelled.map(x => x.reason), ['issue-closed'], 'baseline recovery retires')
  }

  // 1. Main intake was created / taken over after both the request and the close receipt.
  {
    const s = await makeMainClosedChild(t)
    const retired = asRetired(s.request, s.mainIntake)
    const lateTakeover = new Date(Date.parse(s.request().createdAt) + 18_132_000).toISOString()
    s.mainIntake.createdAt = lateTakeover
    s.mainIntake.takeover = { ...s.mainIntake.takeover, takenOverAt: lateTakeover }
    assert.deepEqual((await s.f.diagnosis.recoverPending()).cancelled, [], '1: recovery must not cancel after late main takeover')
    assert.equal(isRetiredBusyCorrection(retired, s.intakeRows), false, '1: retired check rejects late main takeover')
  }

  // 2a. Child issue was updated after main confirmation while still OPEN.
  {
    const s = await makeMainClosedChild(t)
    const retired = asRetired(s.request, s.mainIntake)
    s.child.issueUpdatedAt = new Date(Date.parse(s.mainIntake.externalReview.checkedAt) + 9_000).toISOString()
    assert.deepEqual((await s.f.diagnosis.recoverPending()).cancelled, [], '2a: recovery rejects newer child issueUpdatedAt')
    assert.equal(isRetiredBusyCorrection(retired, s.intakeRows), false, '2a: retired check rejects newer child issueUpdatedAt')
  }

  // 2b. Child external review is newer than main confirmation and its latest target is still OPEN.
  {
    const s = await makeMainClosedChild(t)
    const retired = asRetired(s.request, s.mainIntake)
    s.child.externalReview = { ...s.child.externalReview, checkedAt: new Date(Date.parse(s.mainIntake.externalReview.checkedAt) + 9_000).toISOString() }
    assert.deepEqual((await s.f.diagnosis.recoverPending()).cancelled, [], '2b: recovery rejects newer OPEN child externalReview')
    assert.equal(isRetiredBusyCorrection(retired, s.intakeRows), false, '2b: retired check rejects newer OPEN child externalReview')
  }

  // 3. Main review confirmation timestamp is in the future relative to recovery now().
  {
    const s = await makeMainClosedChild(t)
    const futureReview = new Date(s.getClock() + 3_900_000).toISOString() // 09:55:00-style future vs current clock
    s.mainIntake.externalReview.checkedAt = futureReview
    const retired = { ...s.request(), status: 'cancelled', cancelReason: 'issue-closed', cancelledAt: new Date(s.getClock()).toISOString() }
    assert.deepEqual((await s.f.diagnosis.recoverPending()).cancelled, [], '3: recovery must bound close evidence by current now()')
    assert.equal(isRetiredBusyCorrection(retired, s.intakeRows), false, '3: retired check also rejects future confirmation')
  }

  // 4. Both intakes' mainSessionId were replaced after the request snapshot was captured.
  {
    const s = await makeMainClosedChild(t)
    const retired = asRetired(s.request, s.mainIntake)
    s.mainIntake.mainSessionId = 'replacement-main-session'
    s.child.mainSessionId = 'replacement-main-session'
    assert.equal(s.request().intakeSnapshot.mainSessionId, 'main-issue-session')
    assert.deepEqual((await s.f.diagnosis.recoverPending()).cancelled, [], '4: recovery rejects replaced mainSessionId')
    assert.equal(isRetiredBusyCorrection(retired, s.intakeRows), false, '4: retired check rejects replaced mainSessionId')
  }
})

const mainReceiptAsRetired = (request, mainIntake) => ({
  ...request(), status: 'cancelled', cancelReason: 'issue-closed', cancelledAt: mainIntake.externalReview.checkedAt,
})

test('main close receipt path does not cancel a grounded fix-pending busy route while direct close still does', async t => {
  // A grounded fix-pending item with an unsent busy route is not retired by the parent main receipt,
  // while its direct child-close evidence still retires it as before.
  const s = await makeMainClosedChild(t, { findings: ['REQ-001 missing test', 'REQ-002 error handling is absent'] })
  assert.equal(s.request().status, 'fix-pending')
  assert.equal(s.request().route.error, 'session-busy')
  assert.equal(s.request().diagnosis.grounded, true)
  assert.equal(s.request().diagnosis.verdict, 'solution')
  assert.deepEqual((await s.f.diagnosis.recoverPending()).cancelled, [], 'fix-pending busy route is not cancelled by main receipt')
  assert.equal(s.request().status, 'fix-pending')
  assert.equal(isRetiredBusyCorrection(mainReceiptAsRetired(s.request, s.mainIntake), s.intakeRows), false)

  s.child.issueState = 'CLOSED'
  s.child.issueClosedAt = new Date(Date.parse(s.request().createdAt) + 30_000).toISOString()
  assert.deepEqual((await s.f.diagnosis.recoverPending()).cancelled.map(x => x.reason), ['issue-closed'], 'direct child close still retires fix-pending')
})

test('main close receipt path rejects a replacement main intake taken over after the request before the close', async t => {
  const s = await makeMainClosedChild(t)
  const created = Date.parse(s.request().createdAt)
  const midRound = new Date(created + 30_000).toISOString() // after request, before closeAt (created + 60s)
  s.mainIntake.id = 'intake-main-100-new-round'
  s.mainIntake.createdAt = midRound
  s.mainIntake.takeover = { ...s.mainIntake.takeover, takenOverAt: midRound }
  assert.deepEqual((await s.f.diagnosis.recoverPending()).cancelled, [], 'recovery rejects main taken over after request')
  assert.equal(s.request().status, 'correction-pending')
  assert.equal(isRetiredBusyCorrection(mainReceiptAsRetired(s.request, s.mainIntake), s.intakeRows), false)
})

test('main close receipt path requires an explicit taken-over main record with sessionId and takenOverAt', async t => {
  for (const [label, clearTakeover] of [
    ['missing main takeover object', m => { delete m.takeover }],
    ['missing main takenOverAt', m => { delete m.takeover.takenOverAt }],
    ['missing main takeover sessionId', m => { delete m.takeover.sessionId }],
  ]) {
    const s = await makeMainClosedChild(t)
    clearTakeover(s.mainIntake)
    assert.deepEqual((await s.f.diagnosis.recoverPending()).cancelled, [], label)
    assert.equal(s.request().status, 'correction-pending', label)
    assert.equal(isRetiredBusyCorrection(mainReceiptAsRetired(s.request, s.mainIntake), s.intakeRows), false, label)
  }
})

test('recovery and isRetiredBusyCorrection share the owning main confirmed close receipt for an unsent busy correction', async t => {
  const { f, child, mainIntake, intakeRows, requestId, request } = await makeMainClosedChild(t)
  assert.equal(request().status, 'correction-pending')
  assert.equal(request().correction.error, 'session-busy')
  assert.equal(request().correction.attempts, 0)
  assert.equal(child.issueState, 'OPEN')
  assert.equal(child.externalReview.targets[0].state, 'OPEN')

  const sweep = await f.diagnosis.recoverPending()
  assert.deepEqual(sweep.cancelled, [{ issueKey: ISSUE_KEY, requestId, reason: 'issue-closed' }])
  assert.equal(request().status, 'cancelled')
  assert.equal(request().cancelReason, 'issue-closed')
  assert.deepEqual(request().diagnosis.attempts, 0)
  assert.equal(request().diagnosis.sessionId, null)

  const retired = { ...request(), cancelledAt: mainIntake.externalReview.checkedAt }
  assert.equal(isRetiredBusyCorrection(retired, intakeRows), true)
  assert.equal(isRetiredBusyCorrection({ ...retired, status: 'correction-pending' }, intakeRows), false)
  assert.equal(isRetiredBusyCorrection({ ...retired, cancelReason: 'task-not-active' }, intakeRows), false)
  assert.equal(isRetiredBusyCorrection(retired, undefined), false)
  const badNotice = [
    { ...retired.correction, status: 'delivered' },
    { ...retired.correction, attempts: 1 },
    { ...retired.correction, error: 'inject-failed' },
    { ...retired.correction, receipt: { id: 'r-1' } },
  ]
  for (const correction of badNotice) assert.equal(isRetiredBusyCorrection({ ...retired, correction }, intakeRows), false)
  assert.equal(f.calls.injected.length, 0)
  assert.equal(f.calls.create.length, 0)
})

test('main close receipt association rejects reopen, cross-space, wrong batch or target, out-of-window, wrong ownership and takeover', async t => {
  const { f, child, mainIntake, intakeRows, requestId, request } = await makeMainClosedChild(t)
  const sweepCancelled = await f.diagnosis.recoverPending()
  const retired = { ...request(), cancelledAt: mainIntake.externalReview.checkedAt }
  assert.equal(isRetiredBusyCorrection(retired, intakeRows), true)

  const mainTarget = () => mainIntake.externalReview.targets.find(item => item.key === ISSUE_KEY)
  const cases = [
    ['reopened on main target', () => { mainTarget().state = 'OPEN' }],
    ['main target not acknowledged', () => { mainTarget().hiveCloseAcknowledged = false }],
    ['main review not acknowledged', () => { mainIntake.externalReview.hiveCloseAcknowledged = false }],
    ['non hive-receipt source', () => { mainTarget().close.source = 'external-event' }],
    ['only main issue itself closed, target swapped', () => { mainTarget().key = 'github.com/acme-org/coord#101' }],
    ['close before request createdAt', () => { mainTarget().close.closedAt = new Date(Date.parse(retired.createdAt) - 1).toISOString() }],
    ['review round predates close receipt (different batch)', () => { mainIntake.externalReview.checkedAt = new Date(Date.parse(mainTarget().close.closedAt) - 1).toISOString() }],
    ['close after retired cancelledAt window', () => { mainTarget().close.closedAt = new Date(Date.parse(retired.cancelledAt) + 1).toISOString() }],
    ['review requested for child instead of main', () => { mainIntake.externalReview.requestedKey = ISSUE_KEY }],
    ['child cross-space', () => { child.spaceId = 'another-space' }],
    ['main cross-space', () => { mainIntake.spaceId = 'another-space' }],
    ['child intake id does not match request takeover snapshot', () => { child.id = 'intake-2' }],
    ['child repo number changed', () => { child.number = 23 }],
    ['request intakeSnapshot parent differs from current child parent (reparented)', () => { child.parentKey = 'github.com/acme-org/coord#101' }],
    ['child main session belongs to another main round', () => { mainIntake.mainSessionId = 'other-main-session' }],
  ]
  for (const [label, mutate] of cases) {
    const savedChild = clone(child)
    const savedMain = clone(mainIntake)
    mutate()
    assert.equal(isRetiredBusyCorrection(retired, intakeRows), false, label)
    // Recovery must likewise refuse to retire the busy correction on any of these mismatches.
    f.diagnosisStore.save({ ...f.diagnosisStore.load(), requests: { ...f.diagnosisStore.load().requests, [requestId]: { ...request(), status: 'correction-pending', cancelReason: null, cancelledAt: null } } })
    assert.deepEqual((await f.diagnosis.recoverPending()).cancelled, [], label)
    assert.equal(request().status, 'correction-pending', label)
    Object.assign(child, savedChild)
    for (const k of Object.keys(child)) if (!(k in savedChild)) delete child[k]
    Object.assign(mainIntake, savedMain)
    for (const k of Object.keys(mainIntake)) if (!(k in savedMain)) delete mainIntake[k]
  }

  // Main confirmation after cancelledAt is also outside the retired-cancellation window (recovery uses no upper bound).
  mainIntake.externalReview.checkedAt = new Date(Date.parse(retired.cancelledAt) + 1).toISOString()
  assert.equal(isRetiredBusyCorrection(retired, intakeRows), false)
  mainIntake.externalReview.checkedAt = retired.cancelledAt

  // Restore the valid main receipt and confirm recovery still retires it once unpaused.
  f.diagnosisStore.save({ ...f.diagnosisStore.load(), requests: { ...f.diagnosisStore.load().requests, [requestId]: { ...request(), status: 'correction-pending', cancelReason: null, cancelledAt: null } } })
  assert.equal((await f.diagnosis.recoverPending()).cancelled.length, 1)
  assert.equal(request().status, 'cancelled')
})

test('a paused space keeps a main-close-receipt busy correction pending until unpaused', async t => {
  let paused = false
  const { f, request } = await makeMainClosedChild(t, { isPaused: () => paused })
  paused = true
  assert.deepEqual((await f.diagnosis.recoverPending()).cancelled, [])
  assert.equal(request().status, 'correction-pending')
  paused = false
  assert.equal((await f.diagnosis.recoverPending()).cancelled.length, 1)
  assert.equal(request().status, 'cancelled')
})

test('a paused sweep preserves the busy correction until the registered close can be processed', async t => {
  let paused = false
  let clock = 1000
  const f = makeHost(t, { isPaused: () => paused, now: () => clock })
  f.agents.get('exec-session').status = 'running'
  const result = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  Object.assign(f.base.intake, { issueState: 'CLOSED', issueClosedAt: new Date(2000).toISOString() })
  paused = true
  clock = 3000
  assert.deepEqual((await f.diagnosis.recoverPending()).cancelled, [])
  assert.equal(f.diagnosis.request(result.requestId).status, 'correction-pending')
  paused = false
  assert.equal((await f.diagnosis.recoverPending()).cancelled.length, 1)
  assert.equal(f.diagnosis.request(result.requestId).status, 'cancelled')
  assert.equal(f.calls.injected.length, 0)
})

test('a close cannot discard an attempted correction with missing receipt', async t => {
  const f = makeHost(t, { injectNoop: true })
  const result = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  const before = f.diagnosis.request(result.requestId)
  assert.equal(before.correction.attempts, 1)
  assert.equal(before.correction.error, 'receipt-not-found')
  Object.assign(f.base.intake, { issueState: 'CLOSED', issueClosedAt: new Date(2000).toISOString() })
  assert.deepEqual((await f.diagnosis.recoverPending()).cancelled, [])
  assert.deepEqual(f.diagnosis.request(result.requestId), before)
  assert.equal(f.calls.injected.length, 1)
})

test('correction stays pending without a durable inbox receipt, then retries the same notice and verifies the real delivery', async t => {
  const f = makeHost(t)
  f.options.injectNoop = true
  const findings = ['REQ-001 requires a test but src/feature.js has none.']
  const first = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  assert.equal(first.action, 'correction')
  assert.equal(first.status, 'correction-pending')
  assert.equal(first.reason, 'receipt-not-found')
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.prompt.length, 0)
  assert.equal(f.calls.selectModel.length, 0, 'an ordinary correction notice must not start a model turn')
  const pending = f.diagnosisStore.load().requests[first.requestId]
  assert.equal(pending.status, 'correction-pending')
  assert.equal(pending.correction.status, 'pending')
  assert.equal(pending.correction.error, 'receipt-not-found')
  assert.equal(pending.correction.receipt.found, false)
  const noticeId = pending.correction.noticeId
  assert.ok(noticeId)

  f.options.injectNoop = false
  const second = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(findings), targetInput: f.targetInput })
  assert.equal(second.requestId, first.requestId, 'retry keeps the same logical request')
  assert.equal(second.status, 'corrected')
  assert.equal(f.calls.injected.length, 2)
  assert.equal(f.calls.injected[1].sessionId, 'exec-session')
  assert.equal(f.calls.injected[1].message.id, noticeId, 'retry reuses the notice identity instead of creating a second logical notice')
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.prompt.length, 0)
  const stored = f.diagnosisStore.load().requests[first.requestId]
  assert.equal(stored.correction.status, 'delivered')
  assert.equal(stored.correction.receipt.found, true)
  assert.equal(stored.correction.receipt.source, 'durable-log')
  assert.equal(typeof stored.correction.receipt.seq, 'number')
  assert.ok(stored.correction.verifiedAt)
})

test('correction whose native log cannot be read stays pending, then reconciles the original receipt without reinjecting', async t => {
  const f = makeHost(t, { eventsFail: ({ sessionId }) => sessionId === 'exec-session' })
  const first = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  assert.equal(first.status, 'correction-pending')
  assert.equal(first.reason, 'receipt-unreadable')
  assert.equal(f.calls.injected.length, 1)
  const pending = f.diagnosisStore.load().requests[first.requestId]
  const noticeId = pending.correction.noticeId
  assert.equal(pending.correction.receipt.found, false)
  assert.equal(pending.correction.receipt.unreadable, true)

  f.options.eventsFail = null
  const second = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(), targetInput: f.targetInput })
  assert.equal(second.status, 'corrected')
  assert.equal(f.calls.injected.length, 1, 'the already injected notice is reconciled from the real log, never sent twice')
  const stored = f.diagnosisStore.load().requests[first.requestId]
  assert.equal(stored.correction.noticeId, noticeId)
  assert.equal(stored.correction.receipt.found, true)
  assert.equal(stored.correction.receipt.source, 'durable-log')
})

test('complex deviation records the native prompt, turn and read receipts; concurrent duplicate requests reuse one independent Sol session', async t => {
  const f = makeHost(t)
  const findings = ['REQ-001 missing test', 'REQ-002 error handling is absent']
  const request = () => ({ task: f.task, result: f.deviation(findings), targetInput: f.targetInput })
  const [first, second] = await Promise.all([f.diagnosis.observeDeviation(request()), f.diagnosis.observeDeviation(request())])
  assert.equal(first.status, 'fix-requested')
  assert.equal(second.status, 'fix-requested')
  assert.equal(second.requestId, first.requestId)
  assert.equal(f.calls.create.length, 1, 'duplicate requests must never start a second Sol session')
  assert.equal(f.calls.prompt.length, 1, 'duplicate requests must never send a second diagnosis prompt')
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.injected[0].sessionId, 'exec-session')
  const solSession = f.calls.prompt[0].sessionId
  assert.notEqual(solSession, 'exec-session')
  assert.notEqual(solSession, 'owner-session')
  assert.notEqual(solSession, 'manager-session')
  assert.ok(!f.calls.prompt.some(item => item.sessionId === 'exec-session'), 'diagnosis never replaces execution')
  const stored = f.diagnosisStore.load().requests[first.requestId]
  assert.equal(stored.diagnosis.sessionId, solSession)
  assert.equal(stored.diagnosis.lastAttempt.receipt.prompt.found, true)
  assert.equal(stored.diagnosis.lastAttempt.receipt.prompt.source, 'durable-log')
  assert.equal(stored.diagnosis.lastAttempt.receipt.prompt.rpcId, f.calls.prompt[0].requestId)
  assert.equal(typeof stored.diagnosis.lastAttempt.receipt.prompt.seq, 'number')
  assert.equal(typeof stored.diagnosis.lastAttempt.receipt.turnEndSeq, 'number')
  assert.ok(stored.diagnosis.lastAttempt.receipt.turnEndSeq > stored.diagnosis.lastAttempt.receipt.prompt.seq)
  assert.deepEqual(stored.diagnosis.evidenceFiles, ['src/feature.js'])
  assert.equal(stored.route.status, 'delivered')
  assert.equal(stored.route.receipt.found, true)
  assert.equal(stored.route.receipt.source, 'durable-log')
  assert.equal(stored.route.noticeId, f.calls.injected[0].message.id)
})

test('a completed-looking diagnosis turn without its real native prompt receipt is never accepted', async t => {
  const f = makeHost(t, { omitPromptReceipt: true })
  const out = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['REQ-001 missing test', 'REQ-002 error handling is absent']), targetInput: f.targetInput })
  assert.equal(out.action, 'diagnosis')
  assert.equal(out.status, 'diagnosis-pending')
  assert.equal(out.reason, 'diagnosis-prompt-receipt-unverified')
  assert.equal(f.calls.injected.length, 0, 'an unverified diagnosis cannot be routed or escalated')
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.prompt.length, 1)
  const stored = f.diagnosisStore.load().requests[out.requestId]
  assert.equal(stored.status, 'awaiting-diagnosis')
  assert.equal(stored.diagnosis.lastAttempt.verdict, null)
  assert.equal(stored.diagnosis.lastAttempt.receipt.prompt.found, false)
  assert.equal(stored.escalation, null)
  assert.equal(stored.route, null)
})

test('verified closure retires only an unsent busy direct solution and preserves the Sol evidence', async t => {
  let paused = false
  const f = makeHost(t, { isPaused: () => paused })
  f.agents.get('exec-session').status = 'running'
  const { requestId } = await f.diagnosis.observeDeviation({ task: f.task, targetInput: f.targetInput,
    result: f.deviation(['REQ-001 missing test', 'REQ-002 error handling is absent']) })
  const read = () => f.diagnosis.request(requestId)
  const before = read()
  assert.equal(before.status, 'fix-pending')
  assert.equal(before.route.error, 'session-busy')
  assert.equal(before.route.attempts, 0)
  assert.equal(before.diagnosis.grounded, true)
  f.agents.get('exec-session').status = 'idle'
  const preserved = async () => {
    const snapshot = read()
    const result = await f.diagnosis.recoverPending()
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.cancelled, [])
    assert.deepEqual(read(), snapshot)
  }
  await preserved()
  const intake = f.base.intake
  Object.assign(intake, { issueState: 'CLOSED', issueClosedAt: before.createdAt })
  paused = true
  await preserved()
  paused = false
  for (const patch of [{ attempts: 1 }, { receipt: { found: false } }, { verifiedAt: before.createdAt },
    { channel: 'capacity-resume' }, { sessionId: 'other-session' }, { error: 'receipt-unreadable' }]) {
    const state = f.diagnosisStore.load()
    state.requests[requestId].route = { ...before.route, ...patch }
    f.diagnosisStore.save(state)
    await preserved()
  }
  const state = f.diagnosisStore.load()
  state.requests[requestId] = before
  f.diagnosisStore.save(state)
  const sweep = await f.diagnosis.recoverPending()
  assert.deepEqual(sweep.cancelled, [{ issueKey: ISSUE_KEY, requestId, reason: 'issue-closed' }])
  assert.equal(read().status, 'cancelled')
  assert.deepEqual(read().diagnosis, before.diagnosis)
  assert.deepEqual(read().route, before.route)
  await preserved()
  assert.equal(f.calls.injected.length, 0)
  assert.equal(f.calls.prompt.length, 1)
})

test('a completed solution stays fix-pending while the executor cannot receive it, then delivers with a real receipt without restarting Sol', async t => {
  const f = makeHost(t)
  const findings = ['REQ-001 missing test', 'REQ-002 error handling is absent']
  const call = () => f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(findings), targetInput: f.targetInput })
  f.agents.get('exec-session').status = 'running'
  const first = await call()
  assert.equal(first.status, 'fix-pending')
  assert.equal(first.reason, 'session-busy')
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.prompt.length, 1)
  assert.equal(f.calls.injected.length, 0)
  let stored = f.diagnosisStore.load().requests[first.requestId]
  assert.equal(stored.status, 'fix-pending')
  assert.equal(stored.route.status, 'pending')
  assert.equal(stored.route.error, 'session-busy')
  assert.equal(stored.diagnosis.verdict, 'solution')

  const stillBusy = await call()
  assert.equal(stillBusy.status, 'fix-pending')
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.prompt.length, 1)

  f.agents.get('exec-session').status = 'idle'
  const delivered = await call()
  assert.equal(delivered.requestId, first.requestId)
  assert.equal(delivered.status, 'fix-requested')
  assert.equal(f.calls.create.length, 1, 'retrying conclusion delivery never starts another Sol session')
  assert.equal(f.calls.prompt.length, 1, 'retrying conclusion delivery never sends another diagnosis prompt')
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.injected[0].sessionId, 'exec-session')
  stored = f.diagnosisStore.load().requests[first.requestId]
  assert.equal(stored.route.status, 'delivered')
  assert.equal(stored.route.receipt.found, true)
  assert.equal(stored.route.receipt.source, 'durable-log')
  assert.equal(stored.route.noticeId, f.calls.injected[0].message.id)

  const again = await call()
  assert.equal(again.status, 'fix-requested')
  assert.equal(f.calls.injected.length, 1, 'already delivered conclusions are never replayed')
  assert.equal(f.calls.prompt.length, 1)
})

test('a busy owner receives the unsent escalation after release without a second diagnosis or a new observation', async t => {
  const f = makeHost(t, { diagnosisReply: 'DIAGNOSIS=no-solution\nCAUSE=Conflicting contract.\nEVIDENCE=read src/feature.js' })
  const owner = f.agents.get('owner-session')
  owner.status = 'running'
  const first = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['missing test', 'conflicting contract']), targetInput: f.targetInput })
  assert.equal(first.status, 'escalation-pending')
  assert.equal(first.reason, 'session-busy')
  const saved = () => f.diagnosisStore.load().requests[first.requestId]
  const noticeId = saved().escalation.noticeId
  owner.status = 'idle'
  await f.diagnosis.recoverPending()
  assert.equal(f.calls.injected.length, 0, 'execution still running')
  const record = { ...f.base.record, status: 'settled', seats: [{ ...f.base.record.seats[0], status: 'released' }] }
  f.setLatestExecution({ ...record, manualGate: { active: true } })
  await f.diagnosis.recoverPending()
  assert.equal(f.calls.injected.length, 0, 'manual hold')
  f.setLatestExecution(record)
  await Promise.all([f.diagnosis.recoverPending(), f.diagnosis.recoverPending()])
  assert.equal(saved().status, 'escalated')
  assert.equal(saved().escalation.receipt.found, true)
  await f.diagnosis.recoverPending()
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.injected[0].message.id, noticeId)
  assert.equal(f.calls.injected[0].sessionId, 'owner-session')
  assert.equal(f.calls.prompt.length, 1)
})

test('closed tickets cancel a never-sent escalation without injecting a notice', async t => {
  const f = makeHost(t, { diagnosisReply: 'DIAGNOSIS=no-solution\nCAUSE=Conflicting contract.\nEVIDENCE=read src/feature.js' })
  const owner = f.agents.get('owner-session')
  owner.status = 'running'
  const first = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['missing test', 'conflicting contract']), targetInput: f.targetInput })
  assert.equal(first.reason, 'session-busy')
  f.base.intake.issueState = 'CLOSED'
  owner.status = 'idle'
  await f.diagnosis.recoverPending()
  const saved = f.diagnosisStore.load().requests[first.requestId]
  assert.equal(saved.status, 'cancelled')
  assert.equal(saved.cancelReason, 'issue-closed')
  assert.equal(f.calls.injected.length, 0)
  assert.equal(f.calls.prompt.length, 1)
})

test('no-solution escalation stays pending until the owner receives a durable receipt, then retries the same logical notice exactly once', async t => {
  const f = makeHost(t, {
    diagnosisReply: 'DIAGNOSIS=no-solution\nCAUSE=Product contract is contradictory.\nEVIDENCE=read src/feature.js',
    dropInjectEvent: count => count === 1,
  })
  const findings = ['REQ-001 missing test', 'REQ-002 error handling is absent']
  const call = () => f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(findings), targetInput: f.targetInput })
  const first = await call()
  assert.equal(first.status, 'escalation-pending')
  assert.equal(first.reason, 'receipt-not-found')
  assert.equal(f.calls.injected.length, 1)
  assert.equal(f.calls.injected[0].sessionId, 'owner-session')
  const pending = f.diagnosisStore.load().requests[first.requestId]
  const noticeId = pending.escalation.noticeId
  assert.ok(noticeId)
  assert.equal(pending.escalation.targetRole, 'repo-owner')
  assert.equal(pending.escalation.status, 'pending')
  assert.equal(pending.escalation.receipt.found, false)
  assert.equal(pending.route, null)
  f.setLatestExecution({ ...f.base.record, status: 'settled', seats: [{ ...f.base.record.seats[0], status: 'released' }] })
  await f.diagnosis.recoverPending()
  assert.equal(f.calls.injected.length, 1, 'the sweep never resends an injection with an unknown receipt')

  const second = await call()
  assert.equal(second.requestId, first.requestId)
  assert.equal(second.status, 'escalated')
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.prompt.length, 1)
  assert.equal(f.calls.injected.length, 2)
  assert.equal(f.calls.injected[1].sessionId, 'owner-session')
  assert.equal(f.calls.injected[1].message.id, noticeId)
  const stored = f.diagnosisStore.load().requests[first.requestId]
  assert.equal(stored.escalation.status, 'delivered')
  assert.equal(stored.escalation.targetRole, 'repo-owner')
  assert.equal(stored.escalation.sessionId, 'owner-session')
  assert.equal(stored.escalation.receipt.found, true)
  assert.equal(stored.escalation.receipt.source, 'durable-log')
  assert.equal(typeof stored.escalation.receipt.seq, 'number')

  const third = await call()
  assert.equal(third.status, 'escalated')
  assert.equal(f.calls.injected.length, 2, 'the owner escalation is never duplicated after verified delivery')
  assert.equal(f.calls.prompt.length, 1, 'repeated observation never restarts Sol')
  assert.equal(f.calls.create.length, 1)
})

test('overall pause and paused spaces block correction and diagnosis before any model call or notice', async t => {
  let paused = true
  const f = makeHost(t, { isPaused: () => paused })
  const findings = ['REQ-001 missing test', 'REQ-002 error handling is absent']
  const call = () => f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(findings), targetInput: f.targetInput })
  const overall = await call()
  assert.equal(overall.status, 'paused')
  assert.equal(overall.action, 'none')
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.prompt.length, 0)
  assert.equal(f.calls.injected.length, 0)
  assert.equal(Object.keys(f.diagnosisStore.load().requests).length, 0)

  paused = false
  const active = f.hiveStore.getSpace('space-1')
  f.setSpace({ ...active, lifecycle: { state: 'paused', since: '2026-12-21T10:00:00.000Z', reason: 'user' } })
  const spacePaused = await call()
  assert.equal(spacePaused.status, 'paused')
  assert.equal(spacePaused.action, 'none')
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.prompt.length, 0)
  assert.equal(f.calls.injected.length, 0)
  assert.equal(Object.keys(f.diagnosisStore.load().requests).length, 0)

  f.setSpace(active)
  const resumed = await call()
  assert.equal(resumed.status, 'fix-requested')
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.prompt.length, 1)
})

function evidenceFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive118-evidence-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const worktree = path.join(root, 'worktree')
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true })
  const feature = 'export function delivered() { return "REQ-001 check has no test output" }\n'
  fs.writeFileSync(path.join(worktree, 'src/feature.js'), feature)
  fs.writeFileSync(path.join(worktree, 'short.txt'), 'ok')
  const outside = path.join(root, 'outside-secret.txt')
  fs.writeFileSync(outside, 'OUTSIDE-SECRET-EVIDENCE must never ground a diagnosis\n')
  fs.symlinkSync(outside, path.join(worktree, 'linked-outside.txt'))
  return { root, worktree, feature, outside }
}

const readCall = (callId, argumentsValue, name = 'read') => ({ type: 'tool/call', data: { callId, name, arguments: argumentsValue } })
const readResult = (callId, text, overrides = {}) => ({
  type: 'tool/result',
  data: { callId, message: { toolCallId: callId, isError: false, content: [{ type: 'text', text }], ...(overrides.message ?? {}) }, ...(overrides.data ?? {}) },
})

test('diagnosis grounds only exact native read tools, never preview/status/image/glob/shell lookalikes', t => {
  const f = evidenceFixture(t)
  for (const name of ['preview_status', 'read_status', 'read_image', 'glob', 'shell', 'bash']) {
    const result = inspectDiagnosisReads([readCall('c1', { file_path: 'src/feature.js' }, name), readResult('c1', f.feature)], f.worktree)
    assert.equal(result.grounded, false, name + ' must not ground a diagnosis')
    assert.deepEqual(result.files, [], name)
    assert.equal(result.pathViolation, false, name + ' is not a read and cannot be a read violation')
  }
  const real = inspectDiagnosisReads([readCall('c1', { file_path: 'src/feature.js' }), readResult('c1', f.feature)], f.worktree)
  assert.equal(real.grounded, true)
  assert.deepEqual(real.files, ['src/feature.js'])
})

test('diagnosis parses string JSON and object read arguments and links host message.toolCallId', t => {
  const f = evidenceFixture(t)
  const objectArgs = inspectDiagnosisReads([readCall('c1', { file_path: 'src/feature.js' }), readResult('c1', f.feature)], f.worktree)
  assert.equal(objectArgs.grounded, true)
  assert.deepEqual(objectArgs.files, ['src/feature.js'])
  const stringArgs = inspectDiagnosisReads([readCall('c2', JSON.stringify({ file_path: 'src/feature.js' })), readResult('c2', f.feature)], f.worktree)
  assert.equal(stringArgs.grounded, true)
  assert.deepEqual(stringArgs.files, ['src/feature.js'])
  const hostOnly = inspectDiagnosisReads([
    readCall('c3', { file_path: 'src/feature.js' }),
    { type: 'tool/result', data: { message: { toolCallId: 'c3', isError: false, content: [{ type: 'text', text: f.feature }] } } },
  ], f.worktree)
  assert.equal(hostOnly.grounded, true)
  assert.deepEqual(hostOnly.files, ['src/feature.js'])
})

test('diagnosis rejects mismatched, failed and unpaired read results', t => {
  const f = evidenceFixture(t)
  const mismatched = inspectDiagnosisReads([readCall('real', { file_path: 'src/feature.js' }), readResult('real', f.feature, { message: { toolCallId: 'forged' } })], f.worktree)
  assert.equal(mismatched.grounded, false)
  const unknown = inspectDiagnosisReads([readCall('real', { file_path: 'src/feature.js' }), readResult('other', f.feature)], f.worktree)
  assert.equal(unknown.grounded, false)
  const failed = inspectDiagnosisReads([readCall('c1', { file_path: 'src/feature.js' }), readResult('c1', f.feature, { message: { isError: true } })], f.worktree)
  assert.equal(failed.grounded, false)
  const erroredData = inspectDiagnosisReads([readCall('c1', { file_path: 'src/feature.js' }), readResult('c1', f.feature, { data: { error: 'permission denied' } })], f.worktree)
  assert.equal(erroredData.grounded, false)
  const noRead = inspectDiagnosisReads([readResult('c1', f.feature)], f.worktree)
  assert.equal(noRead.grounded, false)
})

test('diagnosis treats directory escapes and symlink reads as path violations, never evidence', t => {
  const f = evidenceFixture(t)
  for (const [callId, raw] of [['c1', { file_path: '../outside-secret.txt' }], ['c2', JSON.stringify({ file_path: '../outside-secret.txt' })]]) {
    const escaped = inspectDiagnosisReads([readCall(callId, raw), readResult(callId, 'OUTSIDE-SECRET-EVIDENCE must never ground a diagnosis')], f.worktree)
    assert.equal(escaped.grounded, false)
    assert.equal(escaped.pathViolation, true)
  }
  const symlinked = inspectDiagnosisReads([readCall('c3', { file_path: 'linked-outside.txt' }), readResult('c3', 'OUTSIDE-SECRET-EVIDENCE must never ground a diagnosis')], f.worktree)
  assert.equal(symlinked.grounded, false)
  assert.equal(symlinked.pathViolation, true)
  const absolute = inspectDiagnosisReads([readCall('c4', { file_path: f.outside }), readResult('c4', 'OUTSIDE-SECRET-EVIDENCE must never ground a diagnosis')], f.worktree)
  assert.equal(absolute.grounded, false)
  assert.equal(absolute.pathViolation, true)
})

test('diagnosis requires short file reads to actually match the short file content', t => {
  const f = evidenceFixture(t)
  const unrelated = inspectDiagnosisReads([readCall('c1', { file_path: 'short.txt' }), readResult('c1', 'completely unrelated')], f.worktree)
  assert.equal(unrelated.grounded, false)
  assert.deepEqual(unrelated.files, [])
  const matched = inspectDiagnosisReads([readCall('c2', { file_path: 'short.txt' }), readResult('c2', '1\tok')], f.worktree)
  assert.equal(matched.grounded, true)
  assert.deepEqual(matched.files, ['short.txt'])
  const wordContaining = inspectDiagnosisReads([readCall('c3', { file_path: 'short.txt' }), readResult('c3', 'token')], f.worktree)
  assert.equal(wordContaining.grounded, false)
  const longMismatch = inspectDiagnosisReads([readCall('c4', { file_path: 'src/feature.js' }), readResult('c4', 'a completely different long implementation body')], f.worktree)
  assert.equal(longMismatch.grounded, false)
})

test('production Sol diagnosis refuses a status tool echoing source as grounding evidence', async t => {
  const f = makeHost(t, {
    diagnosisReadMode: 'none',
    diagnosisEvidenceScript: ({ append, callId }) => {
      append('tool/call', { callId, name: 'preview_status', arguments: { file_path: 'src/feature.js' } })
      append('tool/result', { callId, message: { isError: false, content: [{ type: 'text', text: 'export function delivered() { return "REQ-001 check has no test output" }\n' }] } })
    },
  })
  const result = await f.diagnosis.observeDeviation({ task: f.task, result: f.deviation(['REQ-001 missing test', 'REQ-002 missing error handling']), targetInput: f.targetInput })
  assert.equal(result.action, 'diagnosis')
  assert.equal(result.status, 'diagnosis-pending')
  assert.equal(result.reason, 'diagnosis-unverified')
  assert.equal(f.diagnosisStore.load().requests[result.requestId].diagnosis.lastAttempt.grounded, false)
  assert.equal(f.calls.injected.length, 0, 'unverified diagnosis must not route a fix or escalate')
})
