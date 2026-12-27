import { allSpaceRepos, displayRepository, repositoryKey } from '../multi-repo.js'
import { RepoDescriptionError } from './description.js'

// Only an explicit, non-negated request for repository descriptions can authorize
// initialization. The words come from the current native user turn, never from model input.
const ACTION_PATTERN = /(?:初始化|生成|创建|建立|补全|编写|撰写|填充|(?<![a-z0-9._/-])(?:initialize|initialise|generate|create|populate)(?![a-z0-9._/-]))/gi
const ALL_REPOSITORY_PATTERN = /(?:(?:所有|全部|每个)(?:已绑定的?|业务|绑定的?)?(?:仓库|仓|工作区)|(?:all|every)(?:\s+the)?(?:\s+business|\s+bound)?\s+(?:repositories|repository|repos|repo))/i
const NEGATIVE_MARKER = /(?:不要|不必要|不需要|不用|无需|无须|不必|没必要|没有必要|禁止|严禁|避免|不许|不准|不允许|不打算|不准备|不计划|不建议|不应|不该|不做|不进行|不想|不愿意|不愿|不想要|不希望|不期望|不再|不支持|不赞成|停止|取消|暂缓|暂不|暂时不|先不|先别|尚未|还没|还未|未要求|未经要求|没有要求|没要求|没有让|没让|没有叫你|没叫你|拒绝|勿|没有|没(?!事|问题)|不(?!妨|如|但|仅|只|光|过)|(?:^|[^分发特告区类级性])别(?!人|的|处|名|样)|do\s+not|don'?t|dont|never|avoid|stop|cancel|no\s+need|not\s+to|\bnot\b)/i
const NEGATIVE_SUFFIX = /(?:不需要|不用|不必|不可以|不行|不要做|不要|无需|无须|禁止|暂缓|暂不|先不|没必要|不做|取消|不急|不着急|以后再说|回头再说|稍后再说|以后再|先看情况|don'?t|do not|not needed|no thanks)\s*(?:了|啦|吧|的)?\s*[。！!?.?\s]*$/i
const NON_COMMAND_PATTERN = /(?:讨论|探讨|聊聊|商量|研究|调研|分析|评估|了解|想知道|好奇|解释|是什么意思|什么意思|什么叫|什么是|怎么|怎样|如何|是否|要不要|需不需要|能不能|可不可以|会不会|有没有|有哪些|哪些|哪个|什么|为何|为什么|多久|多长时间|耗时|影响|风险|后果|好处|坏处|代价|假如|假设|如果|倘若|一旦|设想|考虑|建议|打算|计划|暂缓|待定|以后再说|回头再说|稍后再说|之后再|晚点再说|下次再说|改天|whether|what if|should|could you|would you|how to|why|what does|discuss|consider|maybe|perhaps)/i
const EXCLUSION_PATTERN = /(?:不要|不用|不需要|排除|不包括|不含|除去|跳过|无需|禁止|(?:^|[^分发特告区类级性])别(?:选|包括|包含|算|加|要)|not include|exclude|without)/i
const ASCII_ALIAS = /^[a-z0-9._/-]+$/i
// A list continuation may contain only repository aliases, coordinate/list particles,
// and domain nouns naming what is initialized. Any other content (another verb or query
// object) makes the fragment opaque: it never authorizes repositories outside the
// initialization predicate. This is deliberately structural, not a verb keyword list.
const CLAUSE_BREAK = /(?:[，,]|并且|(?<!合)并|然后|随后|同时|另外|顺便|\b(?:and|then|also)\b)/gi
const LIST_FILLER = /(?:仓库说明|仓库介绍|仓库简介|项目介绍|项目说明|业务仓库|仓库|工作区|说明|简介|介绍|描述|文档|所有|全部|业务|已绑定|绑定的?|(?<![a-z0-9._/-])(?:all|both|the|bound|business|repo(?:sitory|sitories|s)?|descriptions?|introductions?|notes?|overviews?|please|also|too|together)(?![a-z0-9._/-]))/gi
const LIST_CONNECTOR = /(?:请帮我|请|帮我|帮忙|麻烦|先|再|并且|并|然后|随后|同时|另外|顺便|也|都|一起|一并|批量|对于|关于|把|对|将|给|为|的|一下|就|和|以及|及|与|还有|另有|外加|包括|包含|加上|连同|跟|plus|as\s+well|with|for|to|of|on|and|or)/gi

function escapeRegex(value) {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
}

function aliasPattern(alias) {
  const value = alias.toLowerCase()
  if (ASCII_ALIAS.test(value)) {
    return new RegExp('(?<![a-z0-9._/-])' + escapeRegex(value) + '(?![a-z0-9._/-])', 'i')
  }
  return null
}

function buildAliasIndex(repos) {
  const entries = []
  const owners = new Map()
  for (const repo of repos) {
    const key = repositoryKey(repo)
    const aliases = [
      repo.repoName,
      repo.workspaceId,
      repo.displayName,
      displayRepository(repo),
      key,
      repo.remote?.owner && repo.remote?.repo ? repo.remote.owner + '/' + repo.remote.repo : null,
    ]
    for (const raw of aliases) {
      if (typeof raw !== 'string') continue
      const alias = raw.trim().toLowerCase()
      if (alias.length < 2) continue
      const known = owners.get(alias)
      if (known) {
        if (!known.includes(key)) known.push(key)
        continue
      }
      owners.set(alias, [key])
      entries.push({ alias, keys: [key], pattern: aliasPattern(alias) })
    }
  }
  // Fill multi-owner aliases after all repositories were inspected.
  for (const entry of entries) entry.keys = owners.get(entry.alias) ?? entry.keys
  return entries
}

function mentionsOf(clause, aliases) {
  const lower = clause.toLowerCase()
  const keys = new Set()
  const ambiguous = new Set()
  for (const entry of aliases) {
    const hit = entry.pattern ? entry.pattern.test(clause) : lower.includes(entry.alias)
    if (!hit) continue
    if (entry.keys.length === 1) keys.add(entry.keys[0])
    else ambiguous.add(entry.alias)
  }
  return { keys, ambiguous }
}

function isBareRepositoryList(clause, aliases) {
  let rest = clause.toLowerCase()
  // Remove longest aliases first so a short alias cannot consume part of a longer one.
  const ordered = [...aliases].sort((a, b) => b.alias.length - a.alias.length)
  for (const entry of ordered) {
    if (entry.pattern) {
      rest = rest.replace(new RegExp(entry.pattern.source, entry.pattern.flags + 'g'), ' ')
    } else {
      rest = rest.split(entry.alias).join(' ')
    }
  }
  rest = rest.replace(LIST_FILLER, ' ').replace(LIST_CONNECTOR, ' ')
  return rest.replace(/[\s,，、;；:：/|&+()（）\[\]{}【】]+/g, '') === ''
}

function splitClauses(sentence) {
  return sentence.split(CLAUSE_BREAK).map(item => item.trim()).filter(Boolean)
}

function negatedBefore(clause, index) {
  const prefix = clause.slice(0, index).trimEnd()
  return NEGATIVE_MARKER.test(prefix)
}

function negatedAfter(clause) {
  return NEGATIVE_SUFFIX.test(clause.trimEnd())
}

/**
 * Derive the repositories a user explicitly selected for initialization from the
 * trusted current native user text of the calling session. This is deterministic:
 * refusals, discussion, questions, conditions and external notices authorize nothing.
 */
export function resolveRepositoryInitializationIntent({ space, text } = {}) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new RepoDescriptionError('USER_REQUEST_REQUIRED', '没有当前原生用户回合的真实请求；模型参数、requesterLabel 或外部通知不能代替用户授权初始化。')
  }
  let normalized = text.trim()
  if (/(?:请|帮我|帮忙|麻烦|please)/i.test(normalized)) {
    normalized = normalized.replace(/(?:好吗|可以吗|行吗|好不好|可以么|行不行|吗|么)\s*[？?]?\s*$/i, '')
  }
  const repos = allSpaceRepos(space)
  const aliases = buildAliasIndex(repos)
  const selected = new Set()
  let anyPositive = false
  let hadExclusion = false
  let retracted = false
  let ambiguous = false
  const sentences = normalized.match(/[^。！？!?；;\n]+[。！？!?；;\n]*/g) ?? []
  for (const sentence of sentences) {
    const sentenceQuestion = /[？?]/.test(sentence)
    const clauses = splitClauses(sentence)
    let sentencePositive = false
    const sentenceKeys = new Set()
    let leadingKeys = new Set()
    let leadingAll = false
    const cancel = mentions => {
      // An explicit exclusion cancels the named repositories; a bare reversal
      // ("不用了", "以后再说") withdraws what this sentence selected so far.
      const keys = mentions.keys.size > 0 ? mentions.keys : sentenceKeys
      if (keys.size > 0) retracted = true
      for (const key of keys) {
        selected.delete(key)
        sentenceKeys.delete(key)
      }
    }
    for (const clause of clauses) {
      const mentions = mentionsOf(clause, aliases)
      if (mentions.ambiguous.size > 0) ambiguous = true
      const actionMatches = [...clause.matchAll(ACTION_PATTERN)]
      const discussion = sentenceQuestion || NON_COMMAND_PATTERN.test(clause)
      if (actionMatches.length === 0) {
        if (discussion) {
          cancel(mentions)
          sentencePositive = false
          leadingKeys = new Set()
          leadingAll = false
          continue
        }
        if (EXCLUSION_PATTERN.test(clause)) {
          cancel(mentions)
          hadExclusion = true
          sentencePositive = false
          leadingKeys = new Set()
          leadingAll = false
          continue
        }
        const bareList = isBareRepositoryList(clause, aliases)
        if (!bareList) {
          // Another action (a view/check/discussion with its own object) is not a
          // bare continuation of the initialization list. Keep it out of scope.
          sentencePositive = false
          leadingKeys = new Set()
          leadingAll = false
          continue
        }
        if (sentencePositive) {
          for (const key of mentions.keys) {
            selected.add(key)
            sentenceKeys.add(key)
          }
          if (ALL_REPOSITORY_PATTERN.test(clause)) {
            for (const repo of repos) {
              const key = repositoryKey(repo)
              selected.add(key)
              sentenceKeys.add(key)
            }
          }
        } else {
          for (const key of mentions.keys) leadingKeys.add(key)
          if (ALL_REPOSITORY_PATTERN.test(clause)) leadingAll = true
        }
        continue
      }
      if (discussion) {
        cancel(mentions)
        sentencePositive = false
        leadingKeys = new Set()
        leadingAll = false
        continue
      }
      const negative = actionMatches.filter(match => negatedBefore(clause, match.index) || negatedAfter(clause))
      const positive = actionMatches.filter(match => !negative.includes(match))
      if (negative.length > 0 && positive.length > 0) {
        // Mixed polarity in one unpunctuated clause is ambiguous; never infer a branch from it.
        cancel(mentions)
        sentencePositive = false
        leadingKeys = new Set()
        leadingAll = false
        continue
      }
      if (negative.length > 0) {
        cancel(mentions)
        hadExclusion = true
        sentencePositive = false
        leadingKeys = new Set()
        leadingAll = false
        continue
      }
      const scope = mentions.keys.size > 0 ? mentions.keys : leadingKeys
      for (const key of scope) {
        selected.add(key)
        sentenceKeys.add(key)
      }
      if (ALL_REPOSITORY_PATTERN.test(clause) || (mentions.keys.size === 0 && leadingAll)) {
        for (const repo of repos) {
          const key = repositoryKey(repo)
          selected.add(key)
          sentenceKeys.add(key)
        }
      }
      anyPositive = true
      sentencePositive = true
      leadingKeys = new Set()
      leadingAll = false
    }
  }
  if (ambiguous) {
    throw new RepoDescriptionError('USER_SELECTION_AMBIGUOUS', '当前用户回合提到的仓库别名对应多个已绑定仓库，无法确认选择范围；未唤醒任何负责人。')
  }
  if (!anyPositive || (selected.size === 0 && retracted)) {
    throw new RepoDescriptionError('USER_INITIALIZATION_NOT_REQUESTED', '当前用户回合没有明确要求初始化仓库说明；否定、讨论、询问或外部通知不授权初始化。')
  }
  if (selected.size === 0 && !space.multiRepoMode && repos.length === 1 && !hadExclusion && !retracted) {
    selected.add(repositoryKey(repos[0]))
  }
  if (selected.size === 0) {
    throw new RepoDescriptionError('USER_SELECTION_REQUIRED', '当前用户回合没有明确选择要初始化的仓库；不能由模型参数代替用户选择。')
  }
  return { repositoryKeys: [...selected], text: normalized }
}
