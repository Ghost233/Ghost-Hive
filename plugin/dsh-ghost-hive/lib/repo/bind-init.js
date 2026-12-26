import { RepoDescriptionError } from './description.js'

// Trusted user switch for initializing repository notes on binding. The text comes
// only from the current native user turn; model arguments can at most narrow an
// already explicit choice and can never supply the activation themselves.
const ENABLE_ACTION = /(?:开启|启用|打开|允许|保持开启|设为开启|设置为开启|turn\s+on|enable|activate)/i
const DISABLE_ACTION = /(?:关闭|停用|禁用|关掉|取消|设为关闭|设置为关闭|turn\s+off|disable|deactivate)/i
const BIND_CONTEXT = /(?:绑定|新绑定|绑入|bind(?:ing)?|bound)/i
const DESCRIPTION_SUBJECT = /(?:仓库(?:的)?(?:说明|简介|介绍|描述)|项目(?:的)?(?:说明|简介|描述)|repo(?:sitory)?\s*(?:description|note|summary)|绑定(?:时|后)?(?:自动)?(?:生成|初始化)[^。；;\n]{0,16}(?:说明|简介)|(?:自动|按配置)[^。；;\n]{0,16}(?:生成|初始化)[^。；;\n]{0,12}(?:说明|简介))/i
const DESCRIPTION_OUTPUT = /(?:生成|初始化)[^。；;\n]{0,16}(?:说明|简介)|(?:说话|陈述|介绍)/i
const FUTURE_AUTO = /(?:自动|按配置|默认|以后|此后|今后|从现在起|接下来|automatic(?:ally)?|by\s+default|from\s+now\s+on)/i
const NON_COMMAND = /(?:讨论|探讨|聊聊|商量|研究|调研|分析|评估|了解|想知道|好奇|解释|是什么意思|什么意思|什么叫|什么是|怎么|怎样|如何|是否|要不要|需不需要|能不能|可不可以|会不会|有没有|有哪些|哪些|哪个|什么|为何|为什么|多久|多长时间|耗时|影响|风险|后果|好处|坏处|代价|假如|假设|如果|倘若|一旦|设想|考虑|建议|打算|计划|暂缓|待定|以后再说|回头再说|稍后再说|之后再|晚点再说|下次再说|改天|whether|what if|should|could you|would you|how to|why|what does|discuss|consider|maybe|perhaps)/i

function escaped(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

function mentionsSpace(text, space) {
  for (const candidate of [space.id, space.name]) {
    const needle = typeof candidate === 'string' ? candidate.trim() : ''
    if (!needle) continue
    const start = /^[A-Za-z0-9_]/.test(needle) ? '(?<![A-Za-z0-9_])' : ''
    const end = /[A-Za-z0-9_]$/.test(needle) ? '(?![A-Za-z0-9_])' : ''
    if (new RegExp(start + escaped(needle) + end, 'iu').test(text)) return true
  }
  return false
}

function isNegatedAction(text, index) {
  const before = text.slice(Math.max(0, index - 20), index)
  return /(?:不要|别|勿|无需|不必|不用|不需要|暂不|暂时不|先不|尚未|未|不会|不再|不)(?:再|重新|立刻|立即|马上|自动|按配置|默认|先)?\s*$/.test(before)
    || /(?:do\s+not|don't|never|not|no\s+need\s+to|won't|will\s+not)\s+(?:\w+\s+){0,2}$/i.test(before)
}

function actionsOf(text, pattern) {
  const matches = [...text.matchAll(new RegExp(pattern.source, 'gi'))]
  return matches.map(match => ({ index: match.index, negated: isNegatedAction(text, match.index) }))
}

/**
 * Resolve the trusted user's requested on/off state for the space. Throws unless the
 * current user turn itself explicitly requests binding initialization and names the
 * target space unambiguously (when several spaces exist); arguments cannot replace it.
 */
export function resolveBindInitSettingIntent({ space, spaces = [space], text = '', requested } = {}) {
  if (!space?.id) throw new RepoDescriptionError('USER_SETTING_REQUEST_REQUIRED', '缺少目标空间，无法核实绑定初始化开关。')
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw) throw new RepoDescriptionError('USER_SETTING_REQUEST_REQUIRED', '没有当前原生用户回合的真实请求；模型参数或外部通知不能代替用户开启或关闭绑定初始化。')
  if (!BIND_CONTEXT.test(raw) || !DESCRIPTION_SUBJECT.test(raw)) {
    throw new RepoDescriptionError('USER_SETTING_NOT_EXPLICIT', '当前用户消息没有明确提到“绑定时初始化仓库说明”这一设置；未修改开关。')
  }
  if (/[?？]/.test(raw) || /(?:吗|麼|么)\s*[。.!！]*$/.test(raw) || NON_COMMAND.test(raw)) {
    throw new RepoDescriptionError('USER_SETTING_NOT_EXPLICIT', '询问、讨论或条件假设不是用户对绑定初始化仓库说明开关的明确设置；未修改开关。')
  }
  if (typeof requested !== 'boolean') {
    throw new RepoDescriptionError('USER_SETTING_NOT_EXPLICIT', '必须明确给出要开启或关闭绑定初始化仓库说明。')
  }
  const mentioned = spaces.filter(candidate => mentionsSpace(raw, candidate))
  if (mentioned.length > 0 && !mentioned.some(candidate => candidate.id === space.id)) {
    throw new RepoDescriptionError('USER_SETTING_SCOPE_MISMATCH', '模型指定的空间不在当前原生用户回合明确提到的空间范围内；未修改开关。')
  }
  if (mentioned.length === 0 && spaces.length > 1) {
    throw new RepoDescriptionError('USER_SETTING_NOT_EXPLICIT', '当前存在多个空间，用户消息必须明确指定要切换绑定初始化开关的空间；未修改开关。')
  }
  const enableMatches = actionsOf(raw, ENABLE_ACTION)
  const disableMatches = actionsOf(raw, DISABLE_ACTION)
  const futureMatches = actionsOf(raw, FUTURE_AUTO)
  const autoOutput = DESCRIPTION_OUTPUT.test(raw)
  const positiveEnable = enableMatches.some(match => !match.negated)
  const positiveDisable = disableMatches.some(match => !match.negated)
  const negatedEnable = enableMatches.some(match => match.negated)
  const negatedDisable = disableMatches.some(match => match.negated)
  const positiveAuto = futureMatches.some(match => !match.negated)
  const negatedAuto = futureMatches.some(match => match.negated)
  if (positiveEnable && positiveDisable) {
    throw new RepoDescriptionError('USER_SETTING_NOT_EXPLICIT', '用户消息同时包含开启和关闭，无法确定绑定初始化开关要设为哪一状态；未修改。')
  }
  let enabled
  if (positiveDisable) enabled = false
  else if (negatedDisable) {
    throw new RepoDescriptionError('USER_SETTING_NOT_EXPLICIT', '用户要求不要关闭开关，未据此推断要开启；未修改。')
  } else if (positiveEnable) enabled = true
  else if (negatedEnable) enabled = false
  else if (autoOutput && positiveAuto) enabled = true
  else if (autoOutput && negatedAuto) enabled = false
  else {
    throw new RepoDescriptionError('USER_SETTING_NOT_EXPLICIT', '当前用户消息没有明确要求开启或关闭绑定初始化仓库说明；未修改。')
  }
  if (enabled !== requested) {
    throw new RepoDescriptionError('USER_SETTING_SCOPE_MISMATCH', `模型请求将绑定初始化设为${requested ? '开启' : '关闭'}，与当前用户明确要求的状态不一致；未修改开关。`)
  }
  return { enabled, spaceIds: mentioned.map(candidate => candidate.id) }
}
