// Space lifecycle for Ghost Hive (T48): pause, archive, resume and unbind.
//
// Pause stops a space from advancing: its ready orders stay recorded but are never
// dispatched and never auto-backfilled; bindings, configuration, intakes and all
// other records are preserved untouched. Archive is the same stop plus removal from
// the default space view. Unbind removes only the space record itself; native
// sessions, Git branches, worktree directories, intake tickets and execution
// registrations all stay exactly where they are (no automatic resource cleanup).
//
// Every lifecycle action is gated on the CURRENT native user turn: only a direct,
// unambiguous command naming the action and the target space authorizes it, and the
// calling session must be a main session located in one of the space's bound
// workspaces. Reported speech, questions, conditionals and model-composed arguments
// never authorize anything; the unbind disposition is the user's own words taken
// verbatim from the command, never a model-supplied value.
import { readCurrentTurnUserText } from './github-issue.js'
import { assertMainSessionHeader, findCallerRepos } from './intake.js'
import { spaceLifecycleOf } from './store.js'
import { allSpaceRepos } from './multi-repo.js'

export { spaceLifecycleOf }

export class LifecycleError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'LifecycleError'
    this.code = code
  }
}

const COMMAND_RES = [
  { action: 'pause', re: /^(?:请)?暂停\s*空间[\s「"'『]*([^「」"'『』，,；;：:]+?)[\s」"'』]*$/u, en: /^(?:please\s+)?pause\s+space\s+["'『]?(.+?)["'』]?$/iu },
  { action: 'archive', re: /^(?:请)?归档\s*空间[\s「"'『]*([^「」"'『』，,；;：:]+?)[\s」"'』]*$/u, en: /^(?:please\s+)?archive\s+space\s+["'『]?(.+?)["'』]?$/iu },
  { action: 'resume', re: /^(?:请)?恢复\s*空间[\s「"'『]*([^「」"'『』，,；;：:]+?)[\s」"'』]*$/u, en: /^(?:please\s+)?resume\s+space\s+["'『]?(.+?)["'』]?$/iu },
  { action: 'unbind', re: /^(?:请)?(?:解除绑定|解绑|移除)\s*空间[\s「"'『]*([^「」"'『』，,；;：:]+?)[\s」"'』]*$/u, en: /^(?:please\s+)?(?:unbind|remove)\s+space\s+["'『]?(.+?)["'』]?$/iu },
]

const CONDITIONAL_OR_NEGATED = /如果|若|除非|先不|不要|别|暂不|缓一缓|以后再说|考虑|建议|讨论|他说|她说|他们说|告诉我|听说/u
const ANY_LIFECYCLE_VERB_RE = /(?:暂停|归档|恢复|解除绑定|解绑|移除)\s*空间|(?:pause|archive|resume|unbind|remove)\s+space/iu

/**
 * Parse one direct lifecycle command. Only a clause STARTING with the action verb
 * authorizes anything; questions and conditional/reported-speech phrasing never do.
 * Returns { action, spaceName, disposition } or { kind: 'not-direct' }.
 */
export function analyzeLifecycleCommand(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw.trim() === '') return { kind: 'empty' }
  if (/[？?]/.test(raw)) return { kind: 'discussion' }
  // Tolerate the headless CLI echoing its subcommand name before the actual prompt.
  const cleaned = raw.replace(/^headless[\s:：]+/i, '')
  // Only the first sentence can authorize; later sentences never extend the disposition.
  const [head] = cleaned.split(/[。！？!?\n]+/).map(sentence => sentence.trim()).filter(Boolean)
  const clauses = (head ?? '').split(/[，；,;]+/).map(clause => clause.trim()).filter(Boolean)
  const commandClause = clauses[0] ?? ''
  if (CONDITIONAL_OR_NEGATED.test(commandClause)) return { kind: 'not-direct' }
  for (const candidate of COMMAND_RES) {
    const match = candidate.re.exec(commandClause) ?? candidate.en.exec(commandClause)
    if (!match) continue
    // A second clause naming another action (e.g. 「暂停空间 A，归档空间 B」) is conflicting.
    for (const other of clauses.slice(1)) {
      if (ANY_LIFECYCLE_VERB_RE.test(other)) return { kind: 'conflict' }
    }
    // For unbind, the disposition is the remainder of the COMMAND SENTENCE in the
    // user's own words; later sentences never extend it, and it is never model-composed.
    const remainder = (head ?? '')
      .slice((head ?? '').indexOf(match[0]) + match[0].length)
      .replace(/^[\s，,；;：:的]+/u, '')
      .trim()
    return { action: candidate.action, spaceName: match[1].trim(), disposition: remainder }
  }
  return { kind: 'not-direct' }
}

/**
 * Authorize one lifecycle action against the current native user turn and the
 * calling session's origin. Throws LifecycleError on any mismatch; on success
 * returns { userText, disposition }.
 */
export async function authorizeLifecycleAction({ agent, store, workspaceRegistry, action, spaceId }) {
  assertMainSessionHeader(agent)
  const userText = await readCurrentTurnUserText(agent)
  const instruction = analyzeLifecycleCommand(userText)
  if (!instruction || !instruction.action) {
    throw new LifecycleError(
      'EXPLICIT_INTENT_REQUIRED',
      '空间生命周期操作需要当前回合用户直接指令（如「暂停空间 工作」「归档空间 工作」「解除绑定空间 工作」）；转述、疑问、条件句或模型自拟参数均不授权。',
    )
  }
  if (instruction.action !== action) {
    throw new LifecycleError('ACTION_MISMATCH', `当前用户指令是「${instruction.action}」，与本次调用的动作「${action}」不一致，未执行任何变更。`)
  }
  // The command must name exactly the space being mutated (by name or by id), among
  // ALL spaces including archived ones; a mismatch means the model picked its own target.
  const all = store.listSpaces({ includeArchived: true })
  const named = all.filter(space => space.id === instruction.spaceName || space.name === instruction.spaceName)
  if (named.length === 0) {
    throw new LifecycleError('SPACE_NOT_NAMED', `当前用户指令未指明已登记的空间：「${instruction.spaceName}」；未执行任何变更。`)
  }
  // Same-name spaces must be disambiguated by the user with an explicit space ID in the
  // command itself; tool parameters never disambiguate on the user's behalf.
  if (named.length > 1) {
    throw new LifecycleError('AMBIGUOUS_SPACE', `存在多个同名空间「${instruction.spaceName}」；请在指令中直接使用明确空间 ID，工具参数不能替用户消歧。`)
  }
  const target = named.find(space => space.id === spaceId)
  if (!target) {
    throw new LifecycleError('TARGET_MISMATCH', `调用参数目标空间与当前用户指令指明的空间不一致；未执行任何变更。`)
  }
  // Binding origin (#19 trusted native membership path): a bound space may only be
  // mutated from a main session that is a registered member of one of its bound native
  // workspaces (workspaceRegistry sessionIds + canonical path + cwd). Unbound spaces
  // keep the ordinary native main-session entry with no extra approval.
  const repos = allSpaceRepos(target)
  if (repos.length > 0) {
    const callers = findCallerRepos({
      listSpaces: () => store.listSpaces({ includeArchived: true }),
      workspaceRegistry,
      agent,
    })
    if (!callers.some(entry => entry.space.id === spaceId)) {
      throw new LifecycleError('WORKSPACE_MISMATCH', `当前会话不是空间「${target.name}」已绑定原生工作区的登记成员（workspaceRegistry 成员核对失败），不能变更其生命周期。`)
    }
  }
  return { userText, disposition: instruction.disposition ?? '' }
}

export async function pauseSpace({ store, workspaceRegistry, spaceId, reason = null, agent }) {
  await authorizeLifecycleAction({ agent, store, workspaceRegistry, action: 'pause', spaceId })
  return store.setSpaceLifecycle({ spaceId, state: 'paused', reason })
}

export async function archiveSpace({ store, workspaceRegistry, spaceId, reason = null, agent }) {
  await authorizeLifecycleAction({ agent, store, workspaceRegistry, action: 'archive', spaceId })
  return store.setSpaceLifecycle({ spaceId, state: 'archived', reason })
}

export async function resumeSpace({ store, workspaceRegistry, spaceId, agent }) {
  await authorizeLifecycleAction({ agent, store, workspaceRegistry, action: 'resume', spaceId })
  return store.setSpaceLifecycle({ spaceId, state: 'active', reason: null })
}

/**
 * In-flight tickets include held seats and started work without a recorded
 * terminal issue or scope state. A round ending does not end its issue.
*/
export function listInFlightIssues({ intakeStore, executionStore, spaceId }) {
  return intakeStore.listTakeovers()
    .filter(record => record.spaceId === spaceId)
    .filter(record => {
      const execution = executionStore.getByIssue(record.repoKey, record.number)
      if (execution?.spaceId === spaceId && execution.seats.at(-1)?.status === 'held') return true
      return record.startIntent?.requested === true && record.issueState !== 'CLOSED'
        && record.scope?.state !== 'cancelled'
    })
    .map(record => ({
    key: record.repoKey + '#' + record.number,
    repoKey: record.repoKey,
    number: record.number,
    title: record.title,
  }))
}

/**
 * Remove a space from Hive's own records only. Authorization comes from the current
 * user turn (action, target space and - for in-flight tickets - the destination in
 * the user's own words). The disposition is persisted on every in-flight ticket and
 * read back BEFORE the space record is removed: on any failure the space stays and
 * the call can be safely retried. Nothing else - sessions, branches, worktrees,
 * tickets - is touched, and no resource cleanup is performed.
 */
export async function unbindSpace({ store, workspaceRegistry, intakeStore, executionStore, worktreeStore, spaceId, agent }) {
  const space = store.getSpace(spaceId)
  if (!space) throw new LifecycleError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
  const { disposition } = await authorizeLifecycleAction({ agent, store, workspaceRegistry, action: 'unbind', spaceId })
  const inFlight = listInFlightIssues({ intakeStore, executionStore, spaceId })
  if (inFlight.length > 0 && disposition === '') {
    throw new LifecycleError(
      'IN_FLIGHT_DESTINATION_REQUIRED',
      `空间「${space.name}」仍有 ${inFlight.length} 个在途工单（${inFlight.map(item => item.key).join('、')}）；`
      + '解除绑定前必须由当前用户在同一直接指令中明确这些工单的去向（在途任务去向未明确时不得解除绑定）。',
    )
  }
  // Persist and verify every disposition record before touching the space record:
  // a partial failure keeps the space and leaves all records safe to retry.
  for (const item of inFlight) {
    try {
      const written = intakeStore.recordSpaceUnbound({
        ref: { repoKey: item.repoKey, number: item.number },
        spaceName: space.name,
        disposition,
      })
      const last = written?.record?.activity?.at(-1)
      if (!written?.found || last?.type !== 'space-unbound' || last?.disposition !== disposition) {
        throw new Error('去向流水读回校验失败')
      }
    } catch (error) {
      throw new LifecycleError(
        'DISPOSITION_RECORD_FAILED',
        `记录在途工单 ${item.key} 的去向失败（${String(error?.message ?? error)}）；空间「${space.name}」保持不变，可安全重试。`,
      )
    }
  }
  const removed = store.removeSpace({ spaceId })
  return {
    removed,
    inFlight,
    disposition,
    preserved: {
      intakes: intakeStore.listTakeovers().filter(record => record.spaceId === spaceId).length,
      executions: executionStore.list().filter(record => record.spaceId === spaceId).length,
      worktrees: worktreeStore.list().filter(record => record.spaceId === spaceId).length,
    },
    untouched: ['原生会话', 'Git 分支', '工作树目录', '工单与执行登记'],
  }
}
