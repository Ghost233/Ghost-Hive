// Repository description validation: one authoritative short intro (about 30–50 chars)
// plus the bounded four-section detail shown on demand from the project map.

export class RepoDescriptionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RepoDescriptionError'
    this.code = code
  }
}

export const REPO_DESCRIPTION_LIMITS = Object.freeze({
  // 30–50 is the generation target, not a hard pass/fail band. Keep only a
  // generous short-overview cap so slight deviations stay valid while clearly
  // unbounded summary text is still refused.
  summary: Object.freeze({ target: Object.freeze([30, 50]), max: 100 }),
  detailMax: 500,
  maxResources: 8,
})

const FIELD_ALIASES = Object.freeze({
  summary: ['summary', '简介', '介绍'],
  responsibilities: ['responsibilities', 'responsibility', '职责'],
  boundaries: ['boundaries', 'boundary', '边界'],
  contracts: ['contracts', 'contract', 'publicContracts', '公共契约', '契约'],
  keyBusiness: ['keyBusiness', 'key_business', '关键业务', '核心业务'],
  resources: ['resources', 'resource', '资源', '资料入口', '入口'],
})

const FIELD_LABELS = Object.freeze({
  summary: '简介（summary）',
  responsibilities: '职责（responsibilities）',
  boundaries: '边界（boundaries）',
  contracts: '公共契约（contracts）',
  keyBusiness: '关键业务（keyBusiness）',
})

function charLength(value) {
  return [...value].length
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function pick(raw, key) {
  for (const alias of FIELD_ALIASES[key]) {
    if (Object.prototype.hasOwnProperty.call(raw, alias) && raw[alias] !== undefined && raw[alias] !== null) return raw[alias]
  }
  return undefined
}

function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

function cleanResources(value) {
  if (value === undefined || value === null) return []
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n|[;；]+/) : null
  if (items === null) return null
  const cleaned = []
  for (const item of items) {
    if (typeof item !== 'string') return null
    const text = item.replace(/\s+/g, ' ').trim()
    if (text && !cleaned.includes(text)) cleaned.push(text)
  }
  return cleaned
}

/** Accept loose owner output (including Chinese field aliases) and return canonical shape. */
export function normalizeRepositoryDescription(raw) {
  const source = plainObject(raw) ? raw : {}
  const resources = cleanResources(pick(source, 'resources'))
  return {
    summary: cleanText(pick(source, 'summary')),
    responsibilities: cleanText(pick(source, 'responsibilities')),
    boundaries: cleanText(pick(source, 'boundaries')),
    contracts: cleanText(pick(source, 'contracts')),
    keyBusiness: cleanText(pick(source, 'keyBusiness')),
    resources: resources ?? [],
    resourcesInvalid: resources === null,
  }
}

export function validateRepositoryDescription(raw) {
  const errors = []
  if (!plainObject(raw)) return { ok: false, value: null, errors: ['仓库说明必须是 JSON 对象。'] }
  const normalized = normalizeRepositoryDescription(raw)
  for (const key of ['summary', 'responsibilities', 'boundaries', 'contracts', 'keyBusiness']) {
    if (!normalized[key]) errors.push(`缺少必填项：${FIELD_LABELS[key]}`)
  }
  if (normalized.summary) {
    const length = charLength(normalized.summary)
    const max = REPO_DESCRIPTION_LIMITS.summary.max
    if (length > max) {
      errors.push(`${FIELD_LABELS.summary}须保持简短概览（目标约 30～50 字，最多 ${max} 字；当前 ${length} 字）。`)
    }
  }
  const detailFields = ['responsibilities', 'boundaries', 'contracts', 'keyBusiness']
  const detailLength = detailFields.reduce((total, key) => total + charLength(normalized[key]), 0)
    + normalized.resources.reduce((total, item) => total + charLength(item), 0)
  if (detailLength > REPO_DESCRIPTION_LIMITS.detailMax) {
    errors.push(`职责、边界、公共契约、关键业务及资料入口的合计 ${detailLength} 字，超过 ${REPO_DESCRIPTION_LIMITS.detailMax} 字上限。`)
  }
  if (normalized.resourcesInvalid) errors.push('资料入口（resources）必须是字符串数组，或按换行/分号分隔的文本。')
  if (normalized.resources.length > REPO_DESCRIPTION_LIMITS.maxResources) {
    errors.push(`资料入口（resources）最多 ${REPO_DESCRIPTION_LIMITS.maxResources} 条。`)
  }
  if (normalized.resources.some(item => charLength(item) > 200)) errors.push('资料入口（resources）单条不超过 200 字。')
  if (errors.length > 0) return { ok: false, value: null, errors }
  const { resourcesInvalid: _ignored, ...value } = normalized
  return { ok: true, value, errors: [] }
}
