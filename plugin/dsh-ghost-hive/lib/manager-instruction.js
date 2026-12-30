import { createHash } from 'node:crypto'
import { analyzeManagerInstruction, managerRequestAllowed, extractManagerReferences, extractReferences, parseIssueReference, IssueIntakeError } from './github-issue.js'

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
  const displayed = last.findLast(e => e.type === 'assistant/message')?.data?.message?.content ?? []
  const text = displayed.filter(b => b.type === 'text').map(b => b.text).join('\n')
  const shown = extractReferences(text)
  if (!shown.length || !/开工|接管|交办|重新安排/.test(text) || /不(?:重新)?接管|取消|禁止(?:重新)?开工|不要(?:重新)?开工|暂不(?:重新)?开工|先别(?:重新)?开工|暂缓|不得(?:重新)?开工/.test(text)) return null
  const plan = last.slice(user + 1).findLast(e => ['tool/ptc-dispatch', 'tool/call'].includes(e.type) && e.data?.name === 'hive_plan_iteration')
  let args = plan?.data.arguments
  if (typeof args === 'string') { try { args = JSON.parse(args) } catch { return null } }
  if (args?.spaceId !== space.id || !Array.isArray(args.references)) return null
  const success = plan.type === 'tool/ptc-dispatch' ? plan.data.isError === false : Boolean(plan.data.callId && history.some(e =>
    e.type === 'tool/result' && e.seq > plan.seq && e.data?.message?.toolCallId === plan.data.callId && e.data.message.isError === false))
  if (!success) return null
  let refs
  try { refs = args.references.map(parseIssueReference) } catch { return null }
  if (shown.length !== refs.length || !shown.every((r, i) => r.key === refs[i].key)) return null
  if (/跳过|排除|取消|暂缓|不要|只(?:重新)?接管|(?:不|未|别|勿|禁止|拒绝|暂停)[^，。；\n]{0,8}(?:开工|启动|执行)/.test(text)) return null
  const ordered = shown.length > 1 && !/并行|同时开工/.test(text)
  const startRequested = /开工|启动|执行|开始做/.test(evidence.text) || (/(?:开始|重新|再次)?接管/.test(evidence.text) && /(?:并|立即|直接|确认后)\s*(?:重新)?(?:开工|开始执行)/.test(text))
  return { references: shown, ordered, startRequested }
}

export function managerProof(text, key, after = '') {
  return createHash('sha256').update(JSON.stringify([text.trim(), key, after])).digest('hex')
}

export async function managerInstruction({ space, agent, evidence, interpret }) {
  const text = evidence.text.trim()
  if (!text || !Number.isSafeInteger(evidence.userSeq) || !Number.isSafeInteger(evidence.turnSeq)) return null
  const names = space.businessRepos.filter(r => r.remote?.host === 'github.com' && r.remote.owner && r.remote.repo).map(r => r.remote.owner + '/' + r.remote.repo)
  let result = analyzeManagerInstruction(text, names)
  if (!result && /^(?:好[的]?|同意|确认|可以|就按(?:这个|上述)?(?:计划|顺序|方案))[,， ]*(?:请)?(?:(?:开始|继续|立即|重新|再次)\s*)?(?:接管|开工|执行|启动|交办|安排|做)(?:并(?:重新)?开工)?[。！!]?$/u.test(text)) {
    result = previousProposal(await agent.session.readEvents(), evidence, space)
  }
  if (!result && interpret && managerRequestAllowed(text) && text.length <= 1600 && !/[?？“”「」‘’"'`<>]|否|不|别|暂停|等到|如果|假如|讨论|引用|转述|建议|仅|只|排除|跳过|子单|除外|先看|考虑|能否|能不能|吗|么|示例|撤回|取消|停止|之前|以后|稍后/.test(text)) {
    const references = extractManagerReferences(text, names) ?? []
    if (references.length && references.length <= 50 && references.every(ref => names.some(name => name.toLowerCase() === ref.owner + '/' + ref.repo)) && /开工|执行|开干|动手|做|实现|落实|安排|启动|搞定|处理/.test(text)) {
      const decision = await interpret({ spaceId: space.id, evidence: { text, targets: references.map(r => r.key) } })
      if (decision?.decision === 'allow') result = { references, startRequested: true, ordered: references.length > 1 && !/并行|同时/.test(text) }
    }
  }
  if (!result?.references?.length) return null
  if (result.references.length > 50) throw new IssueIntakeError('INVALID_BATCH', '一次最多交办 50 张工单。')
  return result
}
