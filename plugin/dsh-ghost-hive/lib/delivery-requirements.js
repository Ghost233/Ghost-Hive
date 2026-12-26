// #183 (M8 / #184): classify what the ORIGINAL issue actually asks to deliver.
// Report, PR-only and formal merge are distinct levels; publish/deploy remain
// independent external actions parsed by the shared original-requirement parser.
import { parseOriginalRequirements } from './release-deploy.js'
import { unfencedLines } from './artifact-dependency.js'

const RANK = { report: 0, pr: 1, merge: 2 }
const META_LINE_RE = /不追加|分别验证|只按约定验收|的任务|主管核实|不得等待关单|只要求报告或 PR 的任务/
const REPORT_NEGATION_RE = /(?:不要求|无需|不需要|禁止|暂不|取消|不得|不要)\s*(?:交付)?\s*(?:调研|研究)?报告/
const PR_NEGATION_RE = /(?:不要求|无需|不需要|禁止|暂不|取消|不得|不要|不用)\s*(?:提交|提|开)?\s*PR\b/i
const MERGE_NEGATION_RE = /(?:不要求|无需|不需要|不必|不得|禁止|不要|暂不|取消|拒绝|不用|不|未|别|勿)\s*(?:任何|正式)?\s*(?:合入|合并)/
const REPORT_EXPLICIT_CUES = [
  /(?:仅需|只需|只要求|只交付|仅交付|只需交付|仅需交付)\s*(?:调研|研究)?报告/,
  /^\s*[-*]?\s*(?:仅|只)?报告(?:即可|[。.;；]\s*$)/,
  /交付类型\s*[:：]\s*(?:report\b|报告)/i,
  /delivery\s*[:=]\s*['"]?report\b/i,
]
// Weak fallback only: no-code alone never overrides an explicit merge/PR/report.
const NO_CODE_CUES = [/无代码变更|无需代码变更|不需要代码变更|不修改代码|无需代码|不需要代码/]
const PR_EXPLICIT_CUES = [
  /(?:仅需|只需|只要求|只提|仅提|只提交|仅提交|只需提交|仅需提交|仅开|仅需开)\s*(?:提交|提|开)?\s*PR\b/i,
  /^\s*[-*]?\s*(?:仅|只)\s*PR(?:即可|[。.;；]\s*$)/i,
  /提交\s*PR\s*即可/i,
  /交付类型\s*[:：]\s*PR\b/i,
  /delivery\s*[:=]\s*['"]?pr\b/i,
]
const PR_MENTION_CUES = [/(?:提交|提|开)\s*PR\b/i, /(?:仅|只)\s*PR\b/i]
const PR_MERGE_NEGATION_CUES = [/不要求合入|无需合入|不需要合入|不必合入|不合入|不合并|无需合并|不需要合并|暂不合入/]
const MERGE_EXPLICIT_CUES = [
  /(?:需要|必须|要求|应当|应|需|并|直接|完成|执行|走|做|进行)\s*(?:正式)?\s*(?:合入|合并)/,
  /(?:完成|交付|开发|实现)后\s*(?:直接)?\s*(?:正式)?合入/,
  /正式合入\s*(?:到|至|进)/,
  /交付类型\s*[:：]\s*(?:merge\b|正式合入|合入)/i,
  /delivery\s*[:=]\s*['"]?merge\b/i,
  /must\s+be\s+(?:formally\s+)?merged\b/i,
]

/**
 * Return the confirmed ORIGINAL issue text from the takeover baseline.
 * Live issue bodies may be edited after takeover and must not silently weaken
 * the requirement. Missing/truncated/empty snapshots are unreadable (null).
 */
export function originalDeliveryOriginal(record) {
  if (!record || typeof record !== 'object') return null
  if (record.baseline !== undefined) {
    const baseline = record.baseline
    if (!baseline || typeof baseline !== 'object') return null
    if (baseline.bodyTruncated === true) return null
    if (typeof baseline.body !== 'string' || baseline.body.trim() === '') return null
    return { body: baseline.body, title: typeof baseline.title === 'string' ? baseline.title : '' }
  }
  // Legacy intake rows captured before baseline objects existed.
  if (record.bodyTruncated === true) return null
  if (typeof record.bodyExcerpt !== 'string' || record.bodyExcerpt.trim() === '') return null
  return { body: record.bodyExcerpt, title: typeof record.title === 'string' ? record.title : '' }
}

/** Original requirement lines after removing fences, label prefixes and pure meta prose. */
export function deliveryObligationLines(body) {
  const text = typeof body === 'string' ? body : ''
  const out = []
  for (const raw of unfencedLines(text)) {
    const line = String(raw ?? '').trim().replace(/^(?:[-*]\s*)?验收标准\s*[:：]\s*/, '').trim()
    if (line === '' || META_LINE_RE.test(line)) continue
    out.push(line)
  }
  return out
}

/** Parse only original issue prose; fenced examples and meta prose never create requirements. */
export function parseDeliveryRequirements(body) {
  const text = typeof body === 'string' ? body : ''
  const lines = deliveryObligationLines(text)
  let explicitReport = false
  let explicitPr = false
  let explicitMerge = false
  let noCode = false
  for (const raw of lines) {
    const line = String(raw ?? '').trim()
    if (line === '' || META_LINE_RE.test(line)) continue
    if (REPORT_EXPLICIT_CUES.some(re => re.test(line)) && !REPORT_NEGATION_RE.test(line)) explicitReport = true
    if (NO_CODE_CUES.some(re => re.test(line))) noCode = true
    const explicitPrLine = PR_EXPLICIT_CUES.some(re => re.test(line)) && !PR_NEGATION_RE.test(line)
    const mergeLine = MERGE_EXPLICIT_CUES.some(re => re.test(line)) && !MERGE_NEGATION_RE.test(line)
    // "不要求合入" alone never creates a PR requirement; only an explicit PR
    // mention (e.g. "提交 PR，不要求合入") may narrow delivery to PR.
    const negatedMergeAsPr = !explicitReport && !mergeLine && PR_MERGE_NEGATION_CUES.some(re => re.test(line))
      && PR_MENTION_CUES.some(re => re.test(line)) && !PR_NEGATION_RE.test(line)
    if (explicitPrLine || negatedMergeAsPr) explicitPr = true
    if (mergeLine) explicitMerge = true
  }
  // Explicit formal merge outranks weaker PR/report/no-code phrases on other lines.
  // explicitDeliverable is null when the prose has no explicit level cue (unspecified),
  // so callers combining several issues can tell unspecified apart from explicit merge.
  const explicitDeliverable = explicitMerge ? 'merge' : (explicitPr ? 'pr' : (explicitReport ? 'report' : null))
  const deliverable = explicitDeliverable ?? (noCode ? 'report' : 'merge')
  const release = parseOriginalRequirements(text)
  return {
    deliverable,
    explicitDeliverable,
    report: { required: explicitReport || deliverable === 'report' },
    pr: { required: explicitMerge || explicitPr || deliverable === 'pr' },
    merge: { required: deliverable === 'merge' },
    publish: release.publish,
    deploy: release.deploy,
    cues: { report: explicitReport || noCode, pr: explicitPr, merge: explicitMerge, noCode },
  }
}

export function stricterDeliverable(levels = []) {
  let best = 'report'
  for (const level of levels) {
    if (!(level in RANK)) continue
    if (RANK[level] > RANK[best]) best = level
  }
  return levels.length === 0 ? 'merge' : best
}
