// Executor-facing role protocol (#206). It tells an executor how to pick up a
// ticket, make the first verifiable action, deliver to the right recipient and
// re-enter an old ticket without leaking a previous ticket's temporary terms.
// It grants no permission and bypasses no gate, approval or original scope.

import { resultGuidance } from './role-protocol.js'

export const EXECUTOR_ROLE_SKILL = 'hive-executor'

export const executorResultGuidance = resultGuidance('hive_return_task_result') +
  ' 正式任务结果需包含 reference（完整工单）、summary、evidence（非空证据列表），已有 receiptId 保持不变。咨询仍用原回复协议。'

export const EXECUTOR_PROTOCOL = Object.freeze({
  pickup: '接手核对：从本次唤醒信息定位本单原单（原始入口）、指定工作树、当前目录、分支、证据入口、必要现场和结果接收人；只做本单原单范围与已授权事项。',
  firstAction: '首个可核验动作：先核对当前目录与分支/候选（pwd、git rev-parse --abbrev-ref HEAD、git status --short、git rev-parse HEAD），再在指定工作树内实际读取规范、修改或运行最小验证，保留真实命令、退出码或 diff；不以计划、口头确认或聊天声明代替。',
  skills: '专业能力：按需复用仓内已提供的专业 Skill、仓库规范（AGENTS.md、CLAUDE.md、README、CONTRIBUTING.md）、公共契约与测试脚本。跨仓接口以原单指定的 API-Doc、Proto 和需求为准，契约缺失或有歧义时反馈给负责人，不从他仓内部实现推断契约；不要求整套第三方 Skill，不安装插件或第三方 Skill、不改用户配置。强制规范优先；尊重人工调用限制：仅人工调用或未对本会话开放的 Skill（如 modelInvocable=false）不得自行调用。',
  autonomy: '自主与边界：自主选择实现、验证步骤与临时子代理，并亲自核实、整合其结果；新增正式任务、调整他人范围、跨仓契约变化、业务取舍或扩权交负责人协调，不自行猜测放行。子代理内部检查与自查不替代 Hive 的正式独立审查。',
  delivery: '提交结果：提交本单干净候选与真实可核验证据（前台测试命令首行 # [HIVE-TEST] 及退出码），由 Hive 核实并安排正式独立审查；聊天声明不算完成。',
  recipients: '接收人：最终成果交 Hive 核实并安排正式独立审查；同仓提问与回复按需经 hive_tools({ group: "discussion" }) 加载后，优先用 hive_post_issue_discussion 直接写在相关 Issue（明确引用对方完整工单号 owner/repo#N），收到定位提醒后用 hive_read_issue_discussion 按链接只读重读，已读不等于同意让出修改权，无评论权限须报阻塞且未写入的口头结论不生效；联调/证据在途仍可用 hive_exchange 发给对端执行者，咨询、范围或契约事项交本仓负责人（target=owner 或仓库标识）。对方未开工、等待资源或已完成时转询负责人，不为咨询启动开发。',
  reentry: '切回旧单：只按本单原单重新核对目的、原始入口、当前目录、分支、候选、必要证据和交接对象；前一单的临时要求与授权不得串入本单，历史对话、旧结论和未提交改动只作待核实资料。',
})

/** Context boundary lines when a native execution session is reused across tickets or repairs. */
export function executorContextBoundaryLines({ fromIssueKey = null, toIssueKey = null, originalUrl = null } = {}) {
  const from = textOf(fromIssueKey)
  const to = textOf(toIssueKey) ?? '本单'
  const url = textOf(originalUrl)
  return [
    '复用会话上下文边界：',
    `- 当前原生会话按需复用${from === null ? '' : `（前一工单：${from}）`}；本单为 ${to}。只按本单原单${url === null ? '' : `（${url}）`}重新核对目的、范围、待办、授权、验收标准与当前目录/分支/候选。`,
    '- 前期对话、摘要与旧结论只作待核实资料；前一单的临时要求、授权、范围和验收不得继承或串入本单。',
    '- 可按原生能力按需整理上下文（压缩、摘要或清理旧对话）；整理后仍必须从本单原单重新查回未完成待办与验收项，摘要与旧结论不替代原单。',
  ]
}

export function executorRolePointer() {
  return `角色 Skill：${EXECUTOR_ROLE_SKILL}（按需加载；若宿主未提供该 Skill，仍按此内置执行者协议执行，不改变权限、审批或原单范围）。`
}

export function executorProtocolLines() {
  return [
    '执行者协议：',
    '- ' + EXECUTOR_PROTOCOL.pickup,
    '- ' + EXECUTOR_PROTOCOL.firstAction,
    '- ' + EXECUTOR_PROTOCOL.skills,
    '- ' + EXECUTOR_PROTOCOL.autonomy,
    '- ' + EXECUTOR_PROTOCOL.delivery,
    executorResultGuidance,
    '- ' + EXECUTOR_PROTOCOL.recipients,
    '- ' + EXECUTOR_PROTOCOL.reentry,
  ]
}

function textOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function issueKeyOf(record = {}, intake = null) {
  return textOf(record.issueKey) ?? (intake?.repoKey && Number.isSafeInteger(intake.number) ? `${intake.repoKey}#${intake.number}` : '本单工单')
}

function repoSelectorOf(record = {}) {
  if (textOf(record.owner) !== null && textOf(record.repo) !== null) return `${record.owner}/${record.repo}`
  return textOf(record.repoKey)
}

function shortSha(value) {
  return typeof value === 'string' && value.length >= 8 ? value.slice(0, 8) : (textOf(value) ?? null)
}

/** Wake-envelope lines shared by dispatch and resume prompts. */
export function executorWakeLines({ record = {}, intake = null } = {}) {
  const issueKey = issueKeyOf(record, intake)
  const url = textOf(intake?.url)
  const isNoWorktree = record.worktreeMode === 'no-worktree'
  const worktree = textOf(record.worktreePath) ?? '见上方唤醒头登记'
  const branch = textOf(record.branch) ?? '见上方唤醒头登记'
  const selector = repoSelectorOf(record)
  const spaceId = textOf(record.spaceId)
  const lines = [
    isNoWorktree ? '执行者接手信息（无工作树模式，从本次唤醒定位原单、受验对象、证据与接收人）：' : '执行者接手信息（从本次唤醒定位原单、工作树、证据与接收人）：',
    executorRolePointer(),
    spaceId ? `- 本单协作调用 hive_exchange 时使用当前执行记录的 spaceId=${spaceId}。`
      : '- 需要协作时先用 hive_list_spaces 核实本单所属空间，再填写 hive_exchange 的 spaceId。',
    `- 原单：${issueKey}${url === null ? `（原始入口未随唤醒提供：从工单 ${issueKey} 只读获取原文与验收标准，不请求用户复述）` : `（原始入口：${url}）`}`,
    isNoWorktree
      ? `- 执行现场：无工作树模式（${record.workKind === 'investigation' ? '调查任务' : '验证任务'}）；不创建临时 Git 分支、不修改源码，如需改码先回报申请工作树。`
      : `- 指定工作树与分支：${worktree} · ${branch}；只在该工作树与分支写入。`,
    `- 本单接收人：提交结果给 Hive（候选与真实证据由 Hive 核实并安排正式独立审查）；联调/证据用 hive_exchange 发给完整工单 owner/repo#N 对应执行者；咨询、范围或契约事项交本仓负责人（hive_exchange target=owner${selector === null ? '' : `，repository=${selector}`}）。`,
    ...executorProtocolLines(),
  ]
  if (record.lastReuse) {
    lines.push('', ...executorContextBoundaryLines({
      fromIssueKey: record.lastReuse.fromIssueKey ?? record.lastReuse.previousIssueKey ?? null,
      toIssueKey: issueKey,
      originalUrl: url,
    }))
  }
  return lines
}

/** Re-entry checklist for switching back to an old ticket (#206). */
export function executorReentryLines({ record = {}, intake = null, classification = null } = {}) {
  const issueKey = issueKeyOf(record, intake)
  const url = textOf(intake?.url)
  const baseline = intake?.baseline ?? null
  const title = textOf(baseline?.title) ?? textOf(intake?.title)
  const worktree = textOf(record.worktreePath) ?? '见上方唤醒头登记'
  const branch = textOf(record.branch) ?? '见上方唤醒头登记'
  const base = shortSha(record.baseCommit)
  const head = shortSha(classification?.evidenceSummary?.headCommit)
  const selector = repoSelectorOf(record)
  const checked = classification?.acceptance?.checked
  const checkedNote = Array.isArray(checked) && checked.length > 0 ? `已核实验收 ${checked.length} 项` : '按原单验收逐项核对实际证据'
  return [
    '切回旧单核对（只按本单原始范围与授权，不沿用前一单的临时要求、授权或结论）：',
    executorRolePointer(),
    executorResultGuidance,
    `- 目的与原单：${issueKey}${title === null ? '' : `「${title}」`}；目的与范围以原始入口的验收标准与排除项为唯一依据。`,
    `- 原始入口：${url === null ? `未随唤醒提供；从工单 ${issueKey} 只读获取原文与验收标准，不请求用户复述` : url}`,
    `- 当前目录与分支：先核对实际当前目录为 ${worktree}，分支为 ${branch}；基线 ${base ?? '（未记录）'} → 候选 ${head ?? '（待核实）'}。`,
    `- 候选：只认本单分支当前 HEAD ${head ?? '（待核实）'}；前一单候选、未提交改动与旧结论不得带入。`,
    `- 必要证据：只采信本单工作树实际 diff、真实命令退出码、# [HIVE-TEST] 测试回执与${checkedNote}；未核实不算成果。`,
    `- 交接对象：最终成果交 Hive 核实并安排正式独立审查；联调/证据用 hive_exchange 发给完整工单 owner/repo#N 对应执行者；咨询、范围或契约事项交本仓负责人（target=owner${selector === null ? '' : `，repository=${selector}`}）。`,
    '- 前一单的临时要求与授权不得串入本单；若实际目录、分支、候选或证据与本单不符，先只读核对并从本单原单重新定位，不把上一单要求当授权。',
  ]
}
