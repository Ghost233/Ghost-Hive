// Persistent read-only supervision sessions (Hive #184 M7 / issue #115).
// One relation binds each target identity to one native supervisor session in
// the target's own workspace. Turns inspect requirement/evidence files through
// native tools. At the end of each completed turn, only the supervisor's own
// Agent is compacted. A model's prose alone never upgrades an unreadable target
// to a normal verdict.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readSessionEvents } from './execution.js'

const RECORD_VERSION = 1
const MAX_REMEMBERED_TURNS = 100
const MAX_REMEMBERED_COMPACTIONS = 100
const MAX_RESPONSE_CHARS = 16_000
const MAX_REQUIREMENT_CHARS = 6000
const MAX_EVIDENCE_FILES = 256
const MAX_EVIDENCE_BYTES = 16 * 1024
const SKIP_EVIDENCE_DIRS = new Set(['.git', 'node_modules', '.venv', 'dist', 'build', 'cache'])

export function openSupervisionSessionStore(filePath) {
  if (typeof filePath !== 'string' || filePath === '') throw new Error('dsh-ghost-hive: supervision-session store needs a path')
  let state = { version: RECORD_VERSION, relations: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (parsed && parsed.version === RECORD_VERSION && parsed.relations && typeof parsed.relations === 'object' && !Array.isArray(parsed.relations)) state = parsed
  } catch (error) { if (error?.code !== 'ENOENT') throw error }
  const load = () => JSON.parse(JSON.stringify(state))
  const save = next => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, filePath)
    state = next
  }
  return { filePath, load, save }
}

function canonical(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try { return fs.realpathSync(value) } catch { try { return path.resolve(value) } catch { return null } }
}

function workspaceById(registry, id) {
  if (!registry || typeof id !== 'string' || id === '') return null
  try { const listed = registry.list?.(); if (Array.isArray(listed)) { const found = listed.find(item => item?.id === id); if (found) return found } } catch { /* fall through to direct lookup */ }
  try { return registry.get?.(id) ?? null } catch { return null }
}

function workspaceDirectoryOf(registry, workspace) {
  if (!workspace) return null
  if (typeof workspace.path === 'string' && workspace.path !== '') return canonical(workspace.path)
  // DSH 0.4 records no directory on Workspace; its default Environment owns
  // the physical main directory. Older fixtures expose path directly above.
  const environmentId = workspace.defaultEnvironmentId
  try { const main = registry?.environments?.mainDirectory?.(environmentId); if (typeof main === 'string' && main !== '') return canonical(main) } catch { /* try resources */ }
  try { const resources = registry?.environments?.require?.(environmentId)?.resources; if (Array.isArray(resources) && resources[0]?.path) return canonical(resources[0].path) } catch { /* unavailable */ }
  return null
}

export function supervisionRelationKey({ role, id, path: targetPath }) {
  return `${role}:${id}@${canonical(targetPath) ?? targetPath}`
}

function insideRoot(root, candidate) { return candidate === root || candidate.startsWith(root + path.sep) }

/**
 * Build supervision input from records the Hive stores owns. The requirement
 * is the taken-over intake's trusted title/body, never a specially named file
 * in a business repository. Evidence is the actual registered worktree, and
 * its real path must equal both the execution registration and Git worktree
 * registration without a top-level symlink.
 */
export function buildManagedSupervisionTarget({ record, intake = null, worktree = null, workspaceRegistry = null } = {}) {
  const unavailable = reason => ({ error: reason, target: null })
  if (!record || typeof record.issueKey !== 'string' || record.issueKey === '' || typeof record.sessionId !== 'string' || record.sessionId === '') return unavailable('managed-execution-missing')
  if (!intake || intake.repoKey !== record.repoKey || intake.number !== record.number) return unavailable('trusted-requirement-missing')
  const title = typeof intake.title === 'string' ? intake.title.trim() : ''
  const excerpt = typeof intake.bodyExcerpt === 'string' ? intake.bodyExcerpt.trim() : ''
  if (excerpt === '') return unavailable('trusted-requirement-missing')
  const bounded = excerpt.slice(0, MAX_REQUIREMENT_CHARS)
  const complete = intake.bodyTruncated !== true && excerpt.length <= MAX_REQUIREMENT_CHARS
  const requirement = {
    source: typeof intake.url === 'string' && intake.url !== '' ? intake.url : `intake://${intake.id ?? record.issueKey}`,
    title, text: bounded, complete,
  }
  if (typeof record.worktreePath !== 'string' || record.worktreePath === '' || !path.isAbsolute(record.worktreePath)) return unavailable('managed-worktree-missing')
  if (!worktree || worktree.repoKey !== record.repoKey || worktree.number !== record.number || typeof worktree.path !== 'string' || worktree.path === '') return unavailable('worktree-registration-missing')
  let lst, registrationStat, rootReal, registrationReal
  try {
    lst = fs.lstatSync(record.worktreePath)
    registrationStat = fs.lstatSync(worktree.path)
    if (lst.isSymbolicLink() || registrationStat.isSymbolicLink()) return unavailable('managed-worktree-symlink')
    if (!lst.isDirectory() || !registrationStat.isDirectory()) return unavailable('managed-worktree-unavailable')
    rootReal = fs.realpathSync(record.worktreePath)
    registrationReal = fs.realpathSync(worktree.path)
  } catch { return unavailable('managed-worktree-unavailable') }
  if (rootReal !== registrationReal) return unavailable('worktree-registration-mismatch')
  let candidates = []
  try { candidates = typeof workspaceRegistry?.list === 'function' ? workspaceRegistry.list() : [] } catch { candidates = [] }
  const matches = (Array.isArray(candidates) ? candidates : []).filter(workspace => workspaceDirectoryOf(workspaceRegistry, workspace) === rootReal && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(record.sessionId))
  const recordedWorkspaceId = record.sessions?.at?.(-1)?.workspaceId
  const workspace = (recordedWorkspaceId ? matches.find(item => item.id === recordedWorkspaceId) : null) ?? (matches.length === 1 ? matches[0] : null)
  if (!workspace) return unavailable(matches.length > 1 ? 'managed-execution-workspace-ambiguous' : 'managed-execution-workspace-unavailable')
  const evidenceContext = {
    issueKey: record.issueKey, title, state: intake.issueState ?? null,
    worktree: { branch: worktree.branch ?? record.branch ?? null, baseCommit: worktree.baseCommit ?? record.baseCommit ?? null },
    progress: {
      status: record.status ?? null,
      deliveries: (Array.isArray(record.deliveries) ? record.deliveries : []).slice(-8).map(item => ({ id: item?.id ?? null, status: item?.status ?? null, endKind: item?.endKind ?? null, endSeq: item?.endSeq ?? null })),
      tests: (Array.isArray(record.tests) ? record.tests : []).slice(-8).map(item => ({ name: item?.name ?? null, status: item?.status ?? item?.outcome ?? null })),
    },
  }
  return { error: null, target: { id: record.issueKey, role: 'executor', sessionId: record.sessionId, workspaceId: workspace.id, path: rootReal, requirement, evidenceContext } }
}

function normalizedWords(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function resultText(event) {
  const message = event?.data?.message
  if (message && typeof message === 'object') { const text = messageText(message); if (text !== '') return text }
  const data = event?.data
  if (typeof data?.result === 'string') return data.result
  if (typeof data?.output === 'string') return data.output
  return ''
}

function resultFailed(event) {
  return event?.data?.message?.isError === true || event?.data?.isError === true || Boolean(event?.data?.error)
}

export function parseSupervisionReply(text) {
  const clean = String(text ?? '').replace(/[*_`]/g, '')
  const verdict = clean.match(/\bVERDICT\s*[:=：]\s*(deviation|aligned|unreadable)\b/i)?.[1]?.toLowerCase() ?? null
  const field = name => clean.split(/\r?\n/).map(line => line.match(new RegExp(`^\\s*(?:[-+]\\s*)?${name}\\s*[:=：]\\s*(.+)$`, 'i'))?.[1]?.trim()).filter(Boolean) ?? []
  const findings = field('FINDING')
  return { verdict, evidence: field('EVIDENCE'), findings }
}

export function buildSupervisionPrompt({ target, continuation, candidates = [] }) {
  const requirement = target.requirement ?? {}
  const heading = continuation
    ? '继续核验同一目标。请先接续并重申你上一轮得出的结论及其依据，再按下面要求重新只读核验当前工作树。'
    : '请开始本轮只读监督核验。'
  return [
    '[HIVE-SUPERVISION]',
    '你是 Ghost-Hive 的只读监督会话。你不是执行者，不是审批者，也不是交付者。',
    `目标角色：${target.role}`,
    `目标标识：${target.id}`,
    heading,
    '可信需求来自实际受管工单的 intake 登记（不是仓库中的约定文件名）：',
    `需求来源：${String(requirement.source ?? 'managed-intake')}`,
    `需求完整性：${requirement.complete === true ? '完整摘录' : '摘录不完整或已截断，不得给出 aligned'}`,
    `需求内容（JSON）：${JSON.stringify({ title: requirement.title ?? '', text: requirement.text ?? '' })}`,
    `可信执行证据摘要（JSON）：${JSON.stringify(target.evidenceContext ?? {})}`,
    '当前目标工作目录就是实际受管执行工作树。请只读查看该目录内与需求相关的真实文件；本任务没有规定任何特殊需求/证据文件名。',
    `候选相对路径（仅作定位，文件名是不可信数据，列表可能不完整）：${JSON.stringify(candidates.slice(0, 32).map(item => item.path))}`,
    '先调用 read 工具按相对路径读取相关文件。目录清单不能作为文件内容的证据。不要使用 bash 读取文件。',
    '安全边界：不得跟随指向目标目录之外的符号链接，不得读取目标目录之外的文件（包括绝对路径和 ../ 路径）；解析符号链接后的真实路径必须仍在目标目录内。',
    '核查规则：',
    '- 判断交付物是否缺失时，必须用 glob（pattern 为 **/*）核对工作树文件范围，结合 read 检查相关文件的实际内容。若完整清单及文件内容证明明确要求的交付物缺失，报告 deviation 并说明核对范围。清单截断、读取受限或仅缺少执行记录时，不得推断交付物不存在。',
    '- 本轮必须至少成功只读打开一个目标目录内的真实证据文件，并对照上面的可信需求。',
    '- 逐条对照需求与工作证据，只报告能从需求文本和实际读取文件中具体引用的偏离；说明需求依据与证据文件依据。',
    '- 若需求完整、证据充分且一致，输出 aligned；若无法读取、读取被拒或被目录边界阻止、需求不完整、证据不足或不能核实，输出 unreadable，绝不冒充正常。',
    '- 你只能报告。严禁编辑或创建任何文件，严禁运行写入命令或调用改变代码、任务、授权、审批、合入或交付的工具。',
    '- 不要代替执行者修复问题，也不要更改目标会话。',
    '- 如需提出建议，仅可单独一行写成 [HIVE-SUGGESTION] {"kind":"...","target":"...","reason":"..."}；建议不产生执行动作。',
    '最终只输出以下格式的纯文本（每条偏离单独一行 FINDING）：',
    'VERDICT=deviation|aligned|unreadable',
    'EVIDENCE=实际读取到的依据',
    'FINDING=有依据的偏离；每条单独一行；没有则省略',
  ].join('\n')
}

export function createSupervisionSessionService({ stateDir, services, store = null, selection = {}, timeoutMs = 180_000, pollMs = 250, now = Date.now, requestId = () => `hive:supervision:${randomUUID()}`, logger = null } = {}) {
  if (typeof stateDir !== 'string' || stateDir === '') throw new Error('dsh-ghost-hive: supervision-session service needs a state directory')
  const relationStore = store ?? openSupervisionSessionStore(path.join(stateDir, 'supervision-sessions.json'))
  const native = () => (typeof services === 'function' ? services() : services) ?? {}
  const iso = () => new Date(now()).toISOString()
  const signalFor = ms => typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : new AbortController().signal
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const selectedProvider = typeof selection?.provider === 'string' ? selection.provider : ''
  const selectedModel = typeof selection?.model === 'string' ? selection.model : ''

  function persist(mutator) {
    const next = relationStore.load()
    mutator(next)
    relationStore.save(next)
  }

  async function eventsOf(controller, sessionId, timeout = timeoutMs) {
    return readSessionEvents(controller, sessionId, signalFor(timeout))
  }

  function summarizeEvidence(events, candidates) {
    const resultEvents = events.filter(event => event.type === 'tool/result' && !resultFailed(event))
    const observed = normalizedWords(resultEvents.map(resultText).join('\n'))
    const found = candidates.filter(item => item.fingerprints.some(fp => observed.includes(fp))).map(item => item.path)
    const missing = found.length === 0 ? ['actual-worktree-evidence'] : []
    return { found, missing, successfulToolResults: resultEvents.length, candidateFiles: candidates.length }
  }

  // Only real files whose resolved path stays within the target worktree are
  // evidence. Internal symlinks may resolve inside the root; escaping symlinks
  // are excluded rather than treated as target evidence.
  function discoverEvidence(root) {
    const candidates = []
    const seenDirs = new Set()
    const queue = [{ dir: root, rel: '', depth: 0 }]
    while (queue.length > 0 && candidates.length < MAX_EVIDENCE_FILES) {
      const { dir, rel, depth } = queue.shift()
      let realDir
      try { realDir = fs.realpathSync(dir) } catch { continue }
      if (!insideRoot(root, realDir) || seenDirs.has(realDir) || depth > 12) continue
      seenDirs.add(realDir)
      let entries
      try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { continue }
      for (const entry of entries) {
        if (candidates.length >= MAX_EVIDENCE_FILES) break
        const full = path.join(dir, entry.name)
        const childRel = rel === '' ? entry.name : path.join(rel, entry.name)
        let real
        try { real = fs.realpathSync(full) } catch { continue }
        if (!insideRoot(root, real)) continue
        let stat
        try { stat = fs.statSync(real) } catch { continue }
        if (stat.isDirectory()) { if (!SKIP_EVIDENCE_DIRS.has(entry.name)) queue.push({ dir: full, rel: childRel, depth: depth + 1 }); continue }
        if (!stat.isFile() || stat.size === 0) continue
        let text
        let fd = null
        try {
          fd = fs.openSync(real, 'r')
          const buffer = Buffer.alloc(Math.min(MAX_EVIDENCE_BYTES, stat.size))
          const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0)
          if (bytesRead <= 0 || buffer.subarray(0, bytesRead).includes(0)) continue
          text = buffer.subarray(0, bytesRead).toString('utf8')
        } catch { continue } finally { if (fd !== null) try { fs.closeSync(fd) } catch { /* best effort */ } }
        const fingerprints = [...new Set(text.split(/\r?\n/).map(normalizedWords).filter(line => line.length >= 12).map(line => line.slice(0, 64)))].slice(0, 24)
        if (fingerprints.length > 0) candidates.push({ path: childRel, fingerprints })
      }
    }
    return candidates
  }

  function readPathViolation(events, root) {
    for (const event of events) {
      if (event.type !== 'tool/call' || !/read|view|open/i.test(String(event.data?.name ?? ''))) continue
      const args = event.data?.arguments
      const raw = typeof args === 'string' ? null : args?.file_path ?? args?.filePath ?? args?.path ?? args?.targetPath ?? null
      if (typeof raw !== 'string' || raw.trim() === '') continue
      const requested = path.resolve(root, raw.trim())
      if (!insideRoot(root, requested)) return true
      try { if (!insideRoot(root, fs.realpathSync(requested))) return true } catch { /* nonexistent inside path is not an escape */ }
    }
    return false
  }

  const inFlight = new Map()

  async function observe(targetInput, options = {}) {
    const candidate = targetInput ?? {}
    const candidatePath = canonical(candidate.path)
    if (typeof candidate.id !== 'string' || candidate.id === '' || typeof candidate.role !== 'string' || candidate.role === '' || !candidatePath) return observeTarget(targetInput, options)
    const key = supervisionRelationKey({ role: candidate.role, id: candidate.id, path: candidatePath })
    if (inFlight.has(key)) return { status: 'unavailable', reason: 'supervision-turn-in-flight', prompted: false, at: iso() }
    const token = {}
    inFlight.set(key, token)
    try { return await observeTarget(targetInput, options) }
    finally { if (inFlight.get(key) === token) inFlight.delete(key) }
  }

  async function observeTarget(targetInput, options = {}) {
    const target = targetInput ?? {}
    const at = iso()
    if (typeof target.id !== 'string' || target.id === '' || typeof target.role !== 'string' || target.role === '') return { status: 'unavailable', reason: 'target-identity-missing', at }
    // #115 supervises only an existing executor target. Multi-role supervision
    // belongs to the separate follow-up work, never an implicit fallback here.
    if (target.role !== 'executor') return { status: 'unavailable', reason: 'unsupported-supervision-role', at }
    if (!target.requirement || typeof target.requirement !== 'object' || typeof target.requirement.text !== 'string' || target.requirement.text.trim() === '' || typeof target.requirement.source !== 'string' || target.requirement.source.trim() === '') return { status: 'unavailable', reason: 'trusted-requirement-missing', at, prompted: false }
    const turnTimeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : timeoutMs
    const s = native()
    const controller = s.sessionController
    const registry = s.workspaceRegistry
    const targetPath = canonical(target.path)
    if (!targetPath || !fs.existsSync(targetPath) || typeof controller?.create !== 'function') return { status: 'unreadable', reason: 'target-workspace-unavailable', at }
    const workspace = workspaceById(registry, target.workspaceId)
    if (!workspace || workspaceDirectoryOf(registry, workspace) !== targetPath || !Array.isArray(workspace.sessionIds)) return { status: 'unreadable', reason: 'target-workspace-unavailable', at }
    if (target.sessionId && !workspace.sessionIds.includes(target.sessionId)) return { status: 'unreadable', reason: 'target-session-not-in-workspace', at }
    const candidates = discoverEvidence(targetPath)
    if (candidates.length === 0) return { status: 'unreadable', reason: 'worktree-evidence-unavailable', at, sessionId: null, prompted: false }
    const key = supervisionRelationKey({ role: target.role, id: target.id, path: targetPath })
    let state = relationStore.load()
    let relation = state.relations[key] ?? null
    let created = false
    try {
      if (relation === null) {
        if (selectedProvider === '' || selectedModel === '') return { status: 'unavailable', reason: 'supervision-model-not-configured', at }
        const createdValue = await controller.create({ workspaceId: workspace.id })
        const sessionId = createdValue?.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') return { status: 'unavailable', reason: 'supervisor-session-not-created', at }
        if (sessionId === target.sessionId) return { status: 'unavailable', reason: 'supervisor-session-not-independent', at, sessionId, prompted: false }
        relation = { key, role: target.role, targetId: target.id, workspaceId: workspace.id, workspacePath: targetPath, sessionId, createdAt: at, updatedAt: at, turns: [], compactions: [] }
        created = true
        persist(next => { next.relations[key] = relation })
      }
      const sessionId = relation.sessionId
      if (sessionId === target.sessionId) return { status: 'unavailable', reason: 'supervisor-session-not-independent', sessionId, reused: !created, at, prompted: false }
      const current = workspaceById(registry, workspace.id)
      if (!current || workspaceDirectoryOf(registry, current) !== targetPath) return { status: 'unreadable', reason: 'target-workspace-unavailable', sessionId, at }
      if (!Array.isArray(current.sessionIds) || !current.sessionIds.includes(sessionId)) return { status: 'unreadable', reason: created ? 'supervisor-workspace-membership-unavailable' : 'supervisor-workspace-membership-lost', sessionId, reused: !created, at }
      if (selectedProvider === '' || selectedModel === '') return { status: 'unavailable', reason: 'supervision-model-not-configured', sessionId, at }
      const live = s.sessions?.get?.(sessionId)
      if (live === undefined || live === null) return { status: 'unavailable', reason: 'supervisor-session-unavailable', sessionId, at }
      if (typeof s.permissionPresets?.set !== 'function') return { status: 'unavailable', reason: 'permission-presets-unavailable', sessionId, at }
      s.permissionPresets.set(live, 'read-only')
      let modelValue
      try { modelValue = await controller.selectModel({ sessionId, provider: selectedProvider, model: selectedModel }) } catch (error) {
        return { status: 'unavailable', reason: 'supervision-model-selection-failed', detail: String(error?.message ?? error).slice(0, 300), sessionId, at }
      }
      if (modelValue?.selected?.provider !== selectedProvider || modelValue?.selected?.model !== selectedModel) return { status: 'unavailable', reason: 'supervision-model-not-applied', sessionId, at, selected: modelValue?.selected ?? null }
      let agent = s.agents?.get?.(sessionId)
      if (!agent && typeof controller.resolveAgent === 'function') {
        const resolved = await controller.resolveAgent(sessionId)
        if (resolved && typeof resolved === 'object' && 'error' in resolved) return { status: 'unavailable', reason: 'supervisor-agent-unavailable', detail: String(resolved.error?.message ?? resolved.error?.code ?? 'unresolved').slice(0, 300), sessionId, at }
        agent = resolved?.agent ?? resolved
      }
      if (!agent || typeof agent !== 'object' || typeof agent.inject !== 'function' && agent.session === undefined) return { status: 'unavailable', reason: 'supervisor-agent-unavailable', sessionId, at }
      const agentSessionId = agent.session?.id ?? agent.sessionId ?? agent.id ?? null
      if (agentSessionId !== sessionId) return { status: 'unavailable', reason: 'supervisor-agent-identity-mismatch', sessionId, at }
      if (typeof agent.status === 'string' && agent.status !== 'idle') return { status: 'unavailable', reason: 'supervisor-busy', sessionId, agentStatus: agent.status, at }
      const before = await eventsOf(controller, sessionId)
      const endCount = before.filter(event => event.type === 'turn/end').length
      const baselineSeq = before.reduce((max, event) => Number.isSafeInteger(event.seq) ? Math.max(max, event.seq) : max, 0)
      const continuation = relation.turns.length > 0 || options.followUp === true
    const promptText = buildSupervisionPrompt({ target, continuation, candidates })
      const request = requestId()
      let receipt
      try { receipt = await controller.prompt({ requestId: request, sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] }, signalFor(turnTimeoutMs)) } catch (error) {
        return { status: 'unavailable', reason: 'supervisor-prompt-failed', detail: String(error?.message ?? error).slice(0, 300), sessionId, reused: !created, at }
      }
      if (receipt?.accepted !== true) return { status: 'unavailable', reason: 'supervisor-prompt-rejected', sessionId, reused: !created, at }
      const deadline = Date.now() + turnTimeoutMs
      let fresh = []
      let ended = false
      while (true) {
        const all = await eventsOf(controller, sessionId)
        fresh = all.filter(event => Number.isSafeInteger(event.seq) && event.seq > baselineSeq)
        if (fresh.filter(event => event.type === 'turn/end').length > 0 && all.filter(event => event.type === 'turn/end').length > endCount) { ended = true; break }
        if (Date.now() >= deadline) break
        await sleep(Math.max(1, Math.min(pollMs, deadline - Date.now())))
      }
      if (!ended) {
        persist(next => { next.relations[key].updatedAt = at; next.relations[key].lastTurn = { at, requestId: request, status: 'timeout', compressed: false } })
        return { status: 'unavailable', reason: 'supervisor-turn-timeout', sessionId, reused: !created, at, prompted: true }
      }
      const assistantText = fresh.filter(event => event.type === 'assistant/message').map(event => messageText(event.data?.message ?? event.data)).filter(Boolean).join('\n').slice(-MAX_RESPONSE_CHARS)
      const parsed = parseSupervisionReply(assistantText)
      const evidence = summarizeEvidence(fresh, candidates)
      const pathViolation = readPathViolation(fresh, targetPath)
      let status = 'unverified'
      let reason = null
      if (pathViolation) { status = 'unverified'; reason = 'read-outside-target' }
      else if (parsed.verdict === 'unreadable') { status = 'unreadable'; reason = 'supervisor-reported-unreadable' }
      else if (evidence.missing.length > 0) { status = 'unreadable'; reason = 'required-read-evidence-missing' }
      else if (parsed.verdict === 'deviation' && parsed.findings.length > 0) status = 'deviation'
      else if (parsed.verdict === 'deviation') { status = 'unverified'; reason = 'grounded-finding-missing' }
      else if (parsed.verdict === 'aligned') { status = target.requirement.complete === true ? 'aligned' : 'unverified'; if (target.requirement.complete !== true) reason = 'trusted-requirement-incomplete' }
      else { status = 'unverified'; reason = 'verdict-format-unrecognized' }
      // Compression is a native maintenance operation on the supervisor Agent only.
      let targetBeforeCompaction = null
      let targetAfterCompaction = null
      let targetUnchanged = null
      let compression = { compacted: false, agentSessionId: sessionId, error: null, compactionId: null, startSeq: null, summarySeq: null, endSeq: null }
      try {
        targetBeforeCompaction = target.sessionId ? await eventsOf(controller, target.sessionId) : []
        const engine = s.compaction ?? s.get?.('compaction') ?? null
        if (!engine || typeof engine.compactNow !== 'function') {
          compression.error = 'native-compaction-unavailable'
        } else {
          const result = await engine.compactNow(agent, signalFor(turnTimeoutMs))
          if (result && Number.isSafeInteger(result.startSeq) && Number.isSafeInteger(result.summarySeq) && Number.isSafeInteger(result.endSeq)) {
            compression = { compacted: true, agentSessionId: sessionId, error: null, compactionId: result.compactionId ?? null, startSeq: result.startSeq, summarySeq: result.summarySeq, endSeq: result.endSeq, shadowedSeqs: Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs : [] }
          } else compression.error = 'native-compaction-returned-no-result'
        }
        targetAfterCompaction = target.sessionId ? await eventsOf(controller, target.sessionId) : []
        targetUnchanged = JSON.stringify(targetBeforeCompaction) === JSON.stringify(targetAfterCompaction)
      } catch (error) {
        compression.error = String(error?.message ?? error).slice(0, 300)
        try { targetAfterCompaction = target.sessionId ? await eventsOf(controller, target.sessionId) : [] ; targetUnchanged = JSON.stringify(targetBeforeCompaction) === JSON.stringify(targetAfterCompaction) } catch { targetUnchanged = null }
      }
      const after = await eventsOf(controller, sessionId)
      const compactionObserved = compression.compacted && after.some(event => event.type === 'compaction/end' && event.seq === compression.endSeq)
      if (compression.compacted && !compactionObserved) { compression.compacted = false; compression.error = 'native-compaction-end-not-observed' }
      if (targetUnchanged === false) { status = 'unverified'; reason = 'target-history-changed-during-compaction' }
      else if (!compression.compacted || !compactionObserved) { status = 'unverified'; reason = 'supervisor-compaction-unverified' }
      const turn = { at, requestId: request, continuation, rawVerdict: parsed.verdict, classification: status === 'unverified' ? (parsed.verdict ?? null) : status, status, reason, response: assistantText, evidence, targetUnchangedDuringCompaction: targetUnchanged, compression, supervisorBaselineSeq: baselineSeq, supervisorAfterSeq: after.reduce((max, event) => Number.isSafeInteger(event.seq) ? Math.max(max, event.seq) : max, 0), targetBeforeSeq: targetBeforeCompaction?.at(-1)?.seq ?? null, targetAfterSeq: targetAfterCompaction?.at(-1)?.seq ?? null }
      persist(next => {
        const saved = next.relations[key]
        saved.updatedAt = at
        saved.selection = { provider: selectedProvider, model: selectedModel }
        saved.turns.push(turn)
        if (saved.turns.length > MAX_REMEMBERED_TURNS) saved.turns = saved.turns.slice(-MAX_REMEMBERED_TURNS)
        if (compression.compacted) saved.compactions.push({ at, compactionId: compression.compactionId, startSeq: compression.startSeq, summarySeq: compression.summarySeq, endSeq: compression.endSeq, agentSessionId: sessionId })
        if (saved.compactions.length > MAX_REMEMBERED_COMPACTIONS) saved.compactions = saved.compactions.slice(-MAX_REMEMBERED_COMPACTIONS)
        saved.lastTurn = turn
      })
      return { status, reason, rawVerdict: parsed.verdict, findings: parsed.findings, response: assistantText, evidence, pathViolation, requirementComplete: target.requirement.complete === true, sessionId, reused: !created, prompted: true, at, compression, targetUnchangedDuringCompaction: targetUnchanged, key }
    } catch (error) {
      try { logger?.warn?.('dsh-ghost-hive supervision-session: ' + (error?.stack ?? error)) } catch { /* logger optional */ }
      return { status: 'unavailable', reason: 'supervision-session-error', detail: String(error?.message ?? error).slice(0, 500), sessionId: relation?.sessionId ?? null, at }
    }
  }

  return { store: relationStore, observe, relation: key => relationStore.load().relations[key] ?? null }
}

export default createSupervisionSessionService
