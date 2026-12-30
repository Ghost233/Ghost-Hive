import { createHash } from 'node:crypto'
import { analyzeManagerInstruction, extractManagerReferences, extractReferences, parseIssueReference, IssueIntakeError, MANAGER_FOLLOWUP } from './github-issue.js'

// The caller supplies no authority. Only native user words or the last visible,
// completed Hive proposal can supply the set and order of issue identities.
function previousProposal(events, evidence, space) {
  const boundary = events.findIndex(e => e.seq === evidence.turnSeq && e.type === 'turn/start')
  if (boundary < 1) return null
  const history = events.slice(0, boundary)
  const end = history.findLast(e => e.type === 'turn/end')
  if (end?.data?.reason?.kind !== 'completed') return null
  const last = history.slice(history.findLastIndex(e => e.type === 'turn/start'))
  // The Host can inject the role briefing before the real user on the first turn.
  const user = last.findLastIndex(e => e.type === 'user/message' && e.data?.source?.kind === 'user')
  if (user < 0 || last.slice(user + 1).some(e => e.type === 'user/message' && !e.data?.content?.[0]?.text?.startsWith('<'))) return null
  if (last[user].data.content?.some(block => block?.type === 'text' && MANAGER_FOLLOWUP.test(block.text))) return null
  const displayed = last.findLast(e => e.type === 'assistant/message')?.data?.message?.content ?? []
  const text = displayed.filter(b => b.type === 'text').map(b => b.text).join('\n')
  const shown = extractReferences(text)
  if (!shown.length) return null
  const plan = last.slice(user + 1).findLast(e => ['tool/ptc-dispatch', 'tool/call'].includes(e.type) && e.data?.name === 'hive_plan_iteration')
  // An ordinary conversation can also contain a proposal. It needs semantic
  // interpretation of the reply, and cannot supply targets from tool arguments.
  if (!plan) return { references: shown, text }
  let args = plan?.data.arguments
  if (typeof args === 'string') { try { args = JSON.parse(args) } catch { return null } }
  if (args?.spaceId !== space.id || !Array.isArray(args.references)) return null
  const success = plan.type === 'tool/ptc-dispatch' ? plan.data.isError === false : Boolean(plan.data.callId && history.some(e =>
    e.type === 'tool/result' && e.seq > plan.seq && e.data?.message?.toolCallId === plan.data.callId && e.data.message.isError === false))
  if (!success) return null
  let refs
  try { refs = args.references.map(parseIssueReference) } catch { return null }
  if (shown.length !== refs.length || !shown.every((r, i) => r.key === refs[i].key)) return null
  return { references: shown, text, planned: true }
}

export function managerProof(text, key, after = '') {
  return createHash('sha256').update(JSON.stringify([text.trim(), key, after])).digest('hex')
}

export async function managerInstruction({ space, agent, evidence, interpret, repo }) {
  const text = evidence.text.trim()
  if (!text || !Number.isSafeInteger(evidence.userSeq) || !Number.isSafeInteger(evidence.turnSeq)) return null
  const names = (repo ? [repo] : space.businessRepos).filter(r => r.remote?.host === 'github.com' && r.remote.owner && r.remote.repo).map(r => r.remote.owner + '/' + r.remote.repo)
  let result = repo ? null : analyzeManagerInstruction(text, names)
  if (!result) {
    let references = extractManagerReferences(text, names)
    if (!references) return null
    const proposal = references.length ? null : previousProposal(await agent.session.readEvents(), evidence, space)
    if (proposal) references = proposal.references
    if ((repo && references.length !== 1) || !references.length || references.length > 50 || !references.every(ref => names.some(name => name.toLowerCase() === ref.owner + '/' + ref.repo))) return null
    // A successful plan has a deterministic fast path for ordinary assent.
    if (!repo && proposal?.planned && /^(?:好吧?|好的|行|嗯|同意|确认|可以|就按(?:这个|上述)?(?:计划|顺序|方案))[,， ]*(?:请)?(?:(?:开始|继续|立即|重新|再次)\s*)?(?:接管|开工|执行|启动|交办|安排|做)?(?:并(?:重新)?开工)?[。！!]?$/u.test(text)) {
      const plan = analyzeManagerInstruction(proposal.text, names, true)
      if (plan?.startRequested && plan.references.length === references.length && plan.references.every((r, i) => r.key === references[i].key)) {
        return { ...plan, startRequested: !/(?<!重新|再次|开始|继续|立即)接管[。！!]?$/u.test(text) }
      }
    }
    if (!interpret || /^(?:不|别|不要|取消|停|算了)[。！!]?$/u.test(text) || /^(?:>|```|[“「])|(?:先别|不要|禁止|取消|撤回|暂不)(?:重新)?(?:接管|开工|执行)/u.test(text)) return null
    const decision = await interpret({ spaceId: space.id, evidence: { text, targets: references.map(r => r.key), ...(proposal ? { proposal: proposal.text } : {}) } })
    if (decision?.decision !== 'allow' || typeof decision.startRequested !== 'boolean' || typeof decision.ordered !== 'boolean') return null
    result = { references, startRequested: decision.startRequested, ordered: references.length > 1 && decision.ordered }
  }
  if (!result?.references?.length) return null
  if (result.references.length > 50) throw new IssueIntakeError('INVALID_BATCH', '一次最多交办 50 张工单。')
  return result
}
