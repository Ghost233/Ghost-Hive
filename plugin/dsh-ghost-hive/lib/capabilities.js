// Ghost Hive T53b local degradation (#72): pure impact/remedy formatting and
// bounded supervision model probe. Read-only: this module never writes stores,
// never spawns processes and never gates unrelated actions.

import { nextWithSignal } from './supervisor.js'

const LABELS = {
  externalSkills: '外部技能',
  githubAuth: 'GitHub 授权',
  executionModel: '执行模型',
  workspace: '工作区',
  supervision: '监督',
}

function rollupSpaceStatus(entries) {
  if (!entries.length) return 'ok'
  const bad = entries.filter(entry => entry.status === 'unavailable' || entry.status === 'degraded').length
  if (bad === 0) return entries.some(entry => entry.status === 'unknown') ? 'unknown' : 'ok'
  return bad === entries.length ? 'unavailable' : 'degraded'
}

function buildExternalSkills(input = {}) {
  const servicePresent = Boolean(input.available)
  const skillCount = Number.isSafeInteger(input.skillCount) ? input.skillCount : null
  if (!servicePresent) {
    return {
      id: 'externalSkills',
      label: LABELS.externalSkills,
      status: 'unavailable',
      optional: false,
      required: false,
      available: false,
      skillCount: null,
      affectedActions: ['外部技能检索与加载', 'DSH 原生会话创建/恢复（平台级影响：原生预设 skill-filesystem 与 tool-skill 声明 inject=["skills"]，skills 服务缺失时原生会话引导在 DSH 平台层失败，并非 Hive 门禁）'],
      unaffectedActions: ['空间绑定记录快照（snapshot）', '任务看板读取（board）', '模型目录读取与设置查看'],
      impact: '宿主 skills 服务被移除/禁用：超出“仅缺外部技能内容”的范围——DSH 原生预设的 skill-filesystem/tool-skill 等待 skills 服务，原生会话创建/恢复会在平台层报 waiting for skills，两个空间的原生执行会话都受影响；Hive 未添加任何技能门禁。',
      remedy: '在宿主 Cordis 配置中恢复 skill（@deepseek-ai/dsh-skill）行并重启宿主。若只是想停用外部技能内容，不要删除 skill 服务本身，改用空技能目录或关闭上游技能来源（upstream-skills）。',
      detail: '宿主 skills 服务未挂载（ctx.get("skills") 为空）；原生会话引导依赖该服务的边界由隔离 Host 实测记录',
      spaces: [],
    }
  }
  return {
    id: 'externalSkills',
    label: LABELS.externalSkills,
    status: 'ok',
    optional: true,
    required: false,
    available: true,
    skillCount,
    affectedActions: skillCount === 0 ? ['外部技能包内容的使用（当前 0 个可见技能；Hive 不依赖）'] : [],
    unaffectedActions: ['接管 GitHub 工单', '就绪队列与进度查询', '工作树准备与执行派单', '原生模型回合执行', '任务看板与空间设置'],
    impact: skillCount === 0
      ? '当前未安装/未发现外部技能内容（skills 服务正常，可见技能 0 个）。外部技能为可选项（Hive 声明 externalSkillsRequired=false），接管、派单与原生执行均不受限制。'
      : 'skills 服务可用（当前可见技能 ' + (skillCount ?? '若干') + ' 个）；外部技能为可选项，即使为空 Hive 核心流程也不受限制。',
    remedy: '无需修复（外部技能为可选项）。如需外部技能包，放入已登记的技能目录或开启上游技能来源后点击重新检查；请勿直接禁用根 skill 服务，原生预设的 skill-filesystem/tool-skill 依赖它。',
    detail: '宿主 skills 服务已挂载，当前目录可见技能 ' + (skillCount === null ? '未读取' : skillCount) + ' 个',
    spaces: [],
  }
}

function buildGithubAuth(entries) {
  const status = rollupSpaceStatus(entries)
  return {
    id: 'githubAuth',
    label: LABELS.githubAuth,
    status,
    optional: false,
    required: true,
    affectedActions: ['需要实时 GitHub 认证的绑定核验（inspectWorkspace/bindWorkspace）', '工单只读查询与正式接管（readGitHubIssue，认证失效时报 ISSUE_READ_FAILED）'],
    unaffectedActions: ['查看已保存的空间列表与绑定记录（snapshot）', '查看任务看板（board）', 'GitHub 授权正常的其他空间接管与派单', '本地已持久化接管记录的读取'],
    impact: status === 'ok'
      ? '当前已绑定仓库的只读 GitHub 认证均通过实时核对。'
      : '仅 GitHub 认证失效的空间仓库无法完成新的只读工单查询/接管与绑定核验；已保存的空间与看板仍可读，GitHub 授权正常的空间继续正常接管与执行。',
    remedy: '在宿主环境完成只读 gh auth login，或为对应仓库配置受支持的凭据路由（!env GH_CONFIG_DIR=... gh auth git-credential），确保只读 gh 可调用后点击重新检查；请勿把 token 写入仓库配置。',
    detail: entries.length === 0 ? '尚未绑定仓库' : `${entries.filter(e => e.status === 'ok').length}/${entries.length} 个绑定仓库通过只读认证`,
    spaces: entries,
  }
}

function buildExecutionModel(entries) {
  const status = rollupSpaceStatus(entries)
  return {
    id: 'executionModel',
    label: LABELS.executionModel,
    status,
    optional: false,
    required: true,
    affectedActions: ['执行模型不可用空间的执行派单模型调用与回合执行', '将不在宿主目录中的模型配置为角色的新选择（报 MODEL_UNAVAILABLE）'],
    unaffectedActions: ['已接管工单的范围与记录查看', '任务看板与空间列表', '执行模型可用空间的原生执行会话与派单', '在模型目录中选择其他可用模型（hive_configure_model）'],
    impact: status === 'ok'
      ? '各空间执行角色解析到的模型均在宿主可用目录中（或未单独指定而使用宿主默认）。'
      : '仅执行模型失效的空间在派单回合模型调用处失败；其已接管记录、任务板和其他空间的执行派单不受影响，可在设置中改选可用模型恢复。',
    remedy: '在设置或调用 hive_configure_model 为该空间/仓库重新选择宿主模型目录中可用的 provider/model；若 provider 整体被移除，先在宿主模型配置中恢复 provider 再改选。',
    detail: entries.length === 0 ? '尚无绑定仓库的执行模型配置' : `${entries.filter(e => e.status === 'ok').length}/${entries.length} 个空间执行模型可用`,
    spaces: entries,
  }
}

function buildWorkspace(entries) {
  const status = rollupSpaceStatus(entries)
  return {
    id: 'workspace',
    label: LABELS.workspace,
    status,
    optional: false,
    required: true,
    affectedActions: ['工作区缺失空间的工单工作树准备与派单（目录缺失报 ENOENT/preparation-failed 并释放名额，非 Git 根目录报 WORKSPACE_NOT_ROOT）', '依赖该工作区归属的原生会话绑定校验'],
    unaffectedActions: ['空间绑定记录的持久化快照（snapshot 仍列出该空间）', '任务看板查看', '工作区正常空间的工作树准备、接管与执行'],
    impact: status === 'ok'
      ? '所有绑定工作区均已登记在原生工作区注册表且目录与 Git 标记存在。'
      : '仅工作区目录丢失或未登记的空间无法准备工单工作树与派单；绑定信息仍保留在快照中，其他空间可正常使用。',
    remedy: '恢复绑定路径下的本地 Git 仓库目录，或在原生侧重新登记该目录后，在空间设置中使用已有开发分支重新绑定（hive_bind_workspace）。',
    detail: entries.length === 0 ? '尚无绑定工作区' : `${entries.filter(e => e.status === 'ok').length}/${entries.length} 个绑定工作区可用`,
    spaces: entries,
  }
}

function buildSupervision(input = {}) {
  const state = input.state ?? 'unavailable'
  const status = state === 'ok' ? 'ok' : state === 'disabled' ? 'disabled' : 'unavailable'
  return {
    id: 'supervision',
    label: LABELS.supervision,
    status,
    optional: true,
    required: false,
    affectedActions: status === 'ok' ? [] : ['本地监督建议生成、进度复核与监督恢复跟踪（superviseIssue）'],
    unaffectedActions: ['正式接管工单', '执行派单与原生模型回合（基础执行）', '任务看板（board 的 supervision 字段独立报告）', '工作树准备与空间管理'],
    impact: status === 'ok'
      ? '监督模型实时流式探测可用，监督建议路径可工作；监督本身也不是基础执行的前置门禁。'
      : status === 'disabled'
        ? '监督被显式关闭：只跳过监督建议与复核（superviseIssue 返回 disabled），不阻断任何空间的基础执行。'
        : '监督模型不可用或探测失败：仅监督调用返回 unavailable（不抛出阻断异常），基础接管、派单与原生模型回合照常执行。',
    remedy: status === 'disabled'
      ? '如需开启监督，将监督配置 enabled 设为 true 并配置可用监督模型；不开启也不影响基础执行。'
      : '如需本地监督，检查并配置可用的监督模型 provider/model 与端点凭据后重新检查；若不需要监督可保持关闭或忽略，基础执行不依赖监督。',
    detail: input.detail ?? '未提供监督状态',
    spaces: [],
  }
}

export function buildCapabilityDiagnostics({ checkedAt, externalSkills, githubAuth = [], executionModel = [], workspace = [], supervision } = {}) {
  const capabilities = [
    buildExternalSkills(externalSkills),
    buildGithubAuth(githubAuth),
    buildExecutionModel(executionModel),
    buildWorkspace(workspace),
    buildSupervision(supervision),
  ]
  const degraded = capabilities.filter(item => item.status !== 'ok' && item.status !== 'disabled')
  const overall = degraded.length === 0 ? 'ok' : 'degraded'
  const summary = degraded.length === 0
    ? '外部技能、GitHub 授权、执行模型、工作区与监督当前检查均正常（监督关闭亦不影响基础执行）。'
    : `受影响能力：${degraded.map(item => item.label).join('、')}。各项影响范围与修复办法见下，未列出的能力及空间不受限制。`
  return { version: 1, checkedAt: checkedAt ?? new Date().toISOString(), overall, summary, capabilities }
}

/** Bounded read-only live ping of the configured supervision model via Host llm.stream. */
export async function checkSupervisionModel(llm, { provider, model, reasoningEffort, timeoutMs = 8000 } = {}) {
  if (!llm || typeof llm.stream !== 'function') return { ok: false, error: '宿主 llm 流式服务不可用', code: 'llm-unavailable' }
  const ms = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000
  const timeout = AbortSignal.timeout(ms)
  let iterator = null
  try {
    const stream = llm.stream({
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      system: 'You are a read-only capability health check. Reply with OK only.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK for capability health check.' }] }],
      signal: timeout,
    })
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return { ok: false, error: '监督模型未返回异步流', code: 'invalid-response' }
    iterator = stream[Symbol.asyncIterator]()
    let text = ''
    while (true) {
      const { value, done } = await nextWithSignal(iterator, timeout)
      if (done) break
      if (value?.type === 'text-delta' && typeof value.text === 'string') text = (text + value.text).trimStart().slice(0, 80)
      else if (value?.type === 'finish' && value.reason?.kind === 'error') {
        const failure = value.reason.failure
        return { ok: false, error: String(failure?.message ?? failure?.code ?? 'model stream failed').slice(0, 300), code: failure?.code ?? 'llm-error' }
      } else if (value?.type === 'finish' && value.reason?.kind === 'aborted') {
        return { ok: false, error: 'model stream aborted', code: 'aborted' }
      }
    }
    const trimmed = text.trim()
    if (!trimmed) return { ok: false, error: '监督模型返回空响应', code: 'invalid-response' }
    return { ok: true, sample: trimmed.slice(0, 80) }
  } catch (error) {
    if (timeout.aborted) return { ok: false, error: '监督模型探测超时', code: 'timeout' }
    return { ok: false, error: String(error?.message ?? error).slice(0, 300), code: error?.code ?? null }
  } finally {
    if (iterator && typeof iterator.return === 'function') {
      try { void Promise.resolve(iterator.return()).catch(() => {}) } catch { /* already closed */ }
    }
  }
}
