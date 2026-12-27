// Owner-facing repository note protocol. The owner is read-only and returns one
// marked JSON line; the Hive persists it locally, independent of memory plugins.

export const REPO_NOTE_MARKER = 'HIVE-REPO-NOTE'

export function buildRepoNotePrompt({
  requestId, spaceId, repoName, workspaceId, workspacePath, devBranch,
  refresh = false, check = false, fromVersion = null, toVersion = null, previousDescription = null,
  verifiedVersion = null,
}) {
  const branch = devBranch || '未记录'
  const unchangedSample = REPO_NOTE_MARKER + ' {"requestId":"' + requestId + '","unchanged":true}'
  const descriptionSample = REPO_NOTE_MARKER + ' {"requestId":"' + requestId + '","description":{"summary":"...","responsibilities":"...","boundaries":"...","contracts":"...","keyBusiness":"...","resources":["..."]}}'
  const lines = [
    check
      ? `[HIVE-REPO-NOTE-CHECK] 请为仓库「${repoName}」做一次按需职责核对（requestId=${requestId}）；程序已确定性检测到版本变动。`
      : refresh
        ? `[HIVE-REPO-NOTE-REQUEST] 请为仓库「${repoName}」显式刷新唯一一份权威说明（requestId=${requestId}）。`
        : `[HIVE-REPO-NOTE-REQUEST] 请为仓库「${repoName}」生成唯一一份权威说明（requestId=${requestId}）。`,
    `空间：${spaceId} · 仓库工作区：${workspaceId}（${workspacePath}）· 开发分支：${branch}`,
    ...(!check && verifiedVersion
      ? [`版本关联：请求发出时程序确定性读到的仓库 HEAD 为 ${verifiedVersion}；这份说明只会与这一版本关联，之后的新提交由定时核对另行判断。`]
      : []),
    '只读要求：仅阅读仓库内已有文件与 Git 信息；不要修改任何文件、不要运行会写入的命令、不要提交或推送，也不要创建新会话。',
    '内容要求：',
    ...(check
      ? [
        `- 本次版本核对由程序发现版本变动（${fromVersion ?? '未记录'} → ${toVersion ?? '未记录'}）；你不需要判断版本是否变化，只需依据仓库当前文件判断职责是否变化。`,
        '- 普通提交、重构、依赖升级、测试补充或内部实现调整，只要职责、边界、公共契约或关键业务未变，就保留原文：不要润色或重写，只输出下方 unchanged 行。',
        '- 只有职责、边界、公共契约或关键业务确有变化时，才输出下方 description 行并给出更新后的完整说明。',
        '- 当前有效说明原文（供对照保留，无需原样抄回）：' + JSON.stringify(previousDescription ?? null),
      ]
      : refresh
        ? ['- 本次为显式刷新：请以仓库当前文件为准重新核对职责、边界、公共契约与关键业务；职责、边界、契约或关键业务确有变化时返回更新后的完整说明，没有变化可沿用原文，仍只输出一行。']
        : []),
    '- summary：用约 30～50 字（轻微偏差可接受，保持简短概览）概括仓库是做什么的，作为项目地图里的唯一简介。',
    '- responsibilities：职责。boundaries：边界（明确不负责什么）。contracts：公共契约（对外接口、协议、数据格式等）。keyBusiness：关键业务。',
    '- 以上四类正文及 resources 资料入口内容合计不超过 500 字，事实必须来自仓库当前文件，不要猜测。',
    '- resources：资料入口字符串数组（最多 8 条，每条不超过 200 字），例如 README、架构文档、契约文件等真实路径或入口。',
    '输出格式：只输出一行，不要加其他前后缀：',
    ...(check ? [unchangedSample, '职责未变时输出上一行（unchanged:true）；职责确有变化时输出：', descriptionSample] : [descriptionSample]),
    '这是仓库说明请求，不要输出 HIVE-REPLY，也不要把它当作咨询答复。',
  ]
  return lines.join('\n')
}

/** Parse marked owner lines. Non-marked chatter is ignored; malformed marked lines are surfaced. */
export function parseRepoNotes(text) {
  const notes = []
  const malformed = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const index = line.indexOf(REPO_NOTE_MARKER)
    if (index < 0) continue
    let payload = line.slice(index + REPO_NOTE_MARKER.length).trim()
    if (payload.startsWith(':')) payload = payload.slice(1).trim()
    if (!payload) {
      malformed.push({ raw: line, error: '缺少 JSON 内容' })
      continue
    }
    try {
      const parsed = JSON.parse(payload)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.requestId !== 'string' || !parsed.requestId.trim()) {
        malformed.push({ raw: line, error: 'JSON 缺少 requestId' })
        continue
      }
      const note = { requestId: parsed.requestId.trim(), description: parsed.description ?? parsed.repositoryDescription ?? parsed.note ?? null }
      if (parsed.unchanged === true || parsed.keep === true) note.unchanged = true
      notes.push(note)
    } catch (error) {
      malformed.push({ raw: line, error: String(error?.message ?? error) })
    }
  }
  return { notes, malformed }
}
