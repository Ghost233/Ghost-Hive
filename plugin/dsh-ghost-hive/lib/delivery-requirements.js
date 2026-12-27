// #183 (M8 / #184): classify what the ORIGINAL issue actually asks to deliver.
// Report, PR-only and formal merge are distinct levels; publish/deploy remain
// independent external actions parsed by the shared original-requirement parser.
import { parseOriginalRequirements } from './release-deploy.js'
import { unfencedLines } from './artifact-dependency.js'

const RANK = { report: 0, pr: 1, merge: 2 }
const META_LINE_RE = /不追加|分别验证|只按约定验收|主管核实|不得等待关单|只要求报告或 PR 的任务/
// Mask ONLY the negated span (never the whole line) so a negation in one clause
// cannot hide a separate positive clause on the same line. String.replace resets
// lastIndex for global regexes, so sharing these matchers is stateless.
const MERGE_NEGATION_SPANS = [
  /(?:不要求|无需|不需要|不必|不得|禁止|不要|暂不|取消|拒绝|不用|不允许|不准|别|勿|未|不)\s*(?:[^\s，,。.;；、：:]\s*){0,6}?(?:合入|合并)/g,
  /(?:do\s+not|don['’]t|never|must\s+not|mustn['’]t|should\s+not|shouldn['’]t)\s+(?:directly\s+|formally\s+|be\s+)*merg(?:e|ed|ing)\b(?:\s+directly)?/gi,
  /\bno\s+(?:direct\s+)?merg(?:e|ing)\b(?:\s+required)?/gi,
  /\bno\s+need\s+to\s+(?:directly\s+)?merg(?:e|ing)\b/gi,
  /\bwithout\s+(?:directly\s+)?merg(?:ing|e)\b/gi,
]
const PR_NEGATION_SPANS = [
  /(?:不要求|无需|不需要|禁止|暂不|不得|不要|不用)\s*(?:提交|提|开|创建)?\s*(?:代码\s*)?PR\b/gi,
  /(?:do\s+not|don['’]t|never|must\s+not|no\s+need\s+to)\s+(?:open\s+|submit\s+|create\s+)?(?:a\s+)?(?:pull\s+request|PR)\b/gi,
  /\bno\s+(?:code\s+)?(?:pull\s+request|PR)\b(?:\s+is\s+required)?/gi,
  /\bwithout\s+(?:a\s+)?(?:code\s+)?(?:pull\s+request|PR)\b/gi,
  /\b(?:pull\s+request|PR)\s+(?:is\s+)?not\s+required\b/gi,
]
const REPORT_NEGATION_SPANS = [
  /(?:不要求|无需|不需要|禁止|暂不|取消|不得|不要)\s*(?:交付)?\s*(?:调研|研究)?报告/g,
  /\b(?:do\s+not|don['’]t|no\s+need\s+to)\s+(?:deliver\s+|submit\s+)?(?:a\s+)?report\b/gi,
  /\bno\s+report\b/gi,
]
function maskSpans(line, patterns) {
  let out = line
  for (const re of patterns) out = out.replace(re, match => ' '.repeat(match.length))
  return out
}

// Feature-spec phrases negating a code PR ("无需代码 PR" / "no code PR") describe
// functional behavior; alone they prove neither report-only nor merge delivery.
const CODE_PR_SPEC_NEGATION_RE = /(?:无需|不需要|不用|不要求)\s*代码\s*PR\b|\bno\s+code\s+PR\b|\bwithout\s+(?:a\s+)?code\s+PR\b/i
const REPORT_EXPLICIT_CUES = [
  /(?:仅需|只需|只要求|只交付|仅交付|只需交付|仅需交付)\s*(?:调研|研究)?报告/,
  /^\s*(?:[-*]\s*)?(?:\[[ xX]\]\s*)?(?:仅|只)?报告(?:即可|[。.;；]\s*$)/,
  /(?:交付|提交|输出)\s*(?:调研|研究)报告/,
  /交付\s*(?:可核实|可核对|可验证)\s*的\s*(?:调研|研究)?\s*报告/,
  /交付类型\s*[:：]\s*(?:report\b|报告)/i,
  /delivery\s*[:=]\s*['"]?report\b/i,
  /\bdeliver\s+(?:a\s+)?(?:research\s+|investigation\s+)?report\b/i,
  /\breport\s+only\b/i,
]
// Weak fallback only (evaluated after code-PR negations are masked): genuine
// no-code wording never overrides an explicit merge/PR/report.
const NO_CODE_CUES = [/无代码变更|无需代码变更|不需要代码变更|不修改代码|无需代码|不需要代码/]
const PR_EXPLICIT_CUES = [
  /(?:仅需|只需|只要求|只提|仅提|只提交|仅提交|只需提交|仅需提交|仅开|仅需开)\s*(?:提交|提|开)?\s*PR\b/i,
  /^\s*(?:[-*]\s*)?(?:\[[ xX]\]\s*)?(?:仅|只)\s*PR(?:即可|[。.;；]\s*$)/i,
  /提交\s*PR\s*即可/i,
  /\b(?:submit|open)\s+(?:a\s+)?(?:pull\s+request|PR)\b/i,
  /\b(?:PR|pull\s+request)\s+only\b/i,
  /交付类型\s*[:：]\s*PR\b/i,
  /delivery\s*[:=]\s*['"]?pr\b/i,
]
const MERGE_EXPLICIT_CUES = [
  /(?:需要|必须|要求|应当|应|需|并|直接|完成|执行|走|做|进行)\s*(?:正式)?\s*(?:合入|合并)/,
  /(?:完成|交付|开发|实现)后\s*(?:直接)?\s*(?:正式)?合入/,
  /正式合入\s*(?:到|至|进)/,
  /交付类型\s*[:：]\s*(?:merge\b|正式合入|合入)/i,
  /delivery\s*[:=]\s*['"]?merge\b/i,
  /\bmust\s+(?:be\s+)?(?:formally\s+|directly\s+)?merg(?:e|ed)\b/i,
  /\bmerg(?:e|ing)\s+is\s+required\b/i,
  /\bformal\s+merge\s+(?:is\s+)?required\b/i,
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
  let mergeNegated = false
  let codePrSpecNegation = false
  for (const raw of lines) {
    const line = String(raw ?? '').trim()
    if (line === '' || META_LINE_RE.test(line)) continue
    const prMasked = maskSpans(line, PR_NEGATION_SPANS)
    const mergeMasked = maskSpans(line, MERGE_NEGATION_SPANS)
    const reportMasked = maskSpans(line, REPORT_NEGATION_SPANS)
    if (REPORT_EXPLICIT_CUES.some(re => re.test(reportMasked))) explicitReport = true
    if (NO_CODE_CUES.some(re => re.test(prMasked))) noCode = true
    if (PR_EXPLICIT_CUES.some(re => re.test(prMasked))) explicitPr = true
    if (MERGE_EXPLICIT_CUES.some(re => re.test(mergeMasked))) explicitMerge = true
    if (mergeMasked !== line) mergeNegated = true
    if (CODE_PR_SPEC_NEGATION_RE.test(line)) codePrSpecNegation = true
  }
  // Explicit formal merge outranks weaker PR/report/no-code phrases on other lines.
  // explicitDeliverable is null when the prose has no explicit level cue (unspecified),
  // so callers combining several issues can tell unspecified apart from explicit merge.
  // A restriction is not a request to deliver a report. Preserve uncertainty for the caller.
  const explicitDeliverable = explicitMerge ? 'merge' : (explicitPr ? 'pr' : (explicitReport ? 'report' : null))
  const deliverable = explicitDeliverable ?? (noCode ? 'report' : (mergeNegated || codePrSpecNegation ? 'unspecified' : 'merge'))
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

export function combinedDeliveryLevel(requirements) {
  const levels = requirements.map(item => item.explicitDeliverable).filter(Boolean)
  if (requirements.some(item => item.deliverable === 'unspecified') && (!levels.length || levels.includes('merge'))) return 'unspecified'
  if (levels.length) return stricterDeliverable(levels)
  return requirements.some(item => item.cues.noCode) ? 'report' : 'merge'
}

export function stricterDeliverable(levels = []) {
  let best = 'report'
  for (const level of levels) {
    if (!(level in RANK)) continue
    if (RANK[level] > RANK[best]) best = level
  }
  return levels.length === 0 ? 'merge' : best
}
