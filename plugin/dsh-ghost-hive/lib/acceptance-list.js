// Ghost Hive acceptance-checklist extraction (T43a, shared semantics with #25).
//
// Only the checklist under an acceptance heading counts. The detail view uses
// the same heading, checkbox and fence rules as evidence-based resume (#25).
const ACCEPTANCE_HEADING = /^#{1,6}\s*(?:[^#]*?)(验收|acceptance)([^#]*)$/i
const HEADING = /^#{1,6}\s/
const CHECKBOX_LINE_RE = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/
const FENCE_RE = new RegExp('^\\s*(`{3,}|~{3,})')

/**
 * Extract acceptance checklist items from an issue body (or a stored body excerpt).
 * Returns [{ text, checked }] in document order; empty when the body declares none.
 */
export function extractAcceptanceChecklist(body) {
  const items = []
  let fence = null
  let inAcceptance = false
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const fenceMatch = FENCE_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = null
      continue
    }
    if (fence) continue
    if (HEADING.test(line)) {
      inAcceptance = ACCEPTANCE_HEADING.test(line)
      continue
    }
    if (!inAcceptance) continue
    const match = CHECKBOX_LINE_RE.exec(line)
    if (!match) continue
    const text = match[2].trim()
    if (text === '') continue
    items.push({ text, checked: match[1] !== ' ' })
  }
  return items
}

export default extractAcceptanceChecklist
