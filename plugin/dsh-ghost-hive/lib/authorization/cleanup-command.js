// Human-only /hive-cleanup-auth command (#126). Never registered as a model tool.
import { isStartTaskKey, resolveActionPolicy } from './start-policy.js'
import { DISPLAY_MODE } from '../start/authorization.js'

const USAGE = [
  '用法：/hive-cleanup-auth show',
  '　　/hive-cleanup-auth pending',
  '　　/hive-cleanup-auth preview <host/owner/repo#编号>',
  '　　/hive-cleanup-auth approve <host/owner/repo#编号>',
  '　　/hive-cleanup-auth execute <host/owner/repo#编号>',
  '　　/hive-cleanup-auth preview-idle <host/owner/repo#编号>',
  '　　/hive-cleanup-auth approve-idle <host/owner/repo#编号>',
  '　　/hive-cleanup-auth execute-idle <host/owner/repo#编号>',
  '　　/hive-cleanup-auth reject|revoke <host/owner/repo#编号>',
  'approve / approve-idle 在当前只读预览（planDigest）与当前策略修订上记录一次性人工授权（默认 30 分钟有效）；现场或策略变化后须重新预览批准。',
  '执行前重算现场，未交付（delivered 模式）/未保存（idle 模式）/在用/写权未交回/在途回执/活跃参与者/归属不明/脏工作树一律保留；idle 模式不归档原生会话。',
].join('\n')

export function parseCleanupAuthorizationCommand(rawInput) {
  let text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (text.startsWith('/hive-cleanup-auth')) text = text.slice('/hive-cleanup-auth'.length).trim()
  if (text === '' || text === 'help') return { action: 'help' }
  const [verb, ...rest] = text.split(/\s+/)
  if (verb === 'show' || verb === 'pending') return rest.length === 0 ? { action: verb } : { error: `「${verb}」不接受参数。` }
  if (['preview', 'approve', 'execute', 'preview-idle', 'approve-idle', 'execute-idle', 'reject', 'revoke'].includes(verb)) {
    if (rest.length !== 1 || !isStartTaskKey(rest[0])) return { error: `格式：/hive-cleanup-auth ${verb} <完整 host/owner/repo#编号>` }
    return { action: verb, issueKey: rest[0] }
  }
  return { error: `未知子命令：${verb}\n${USAGE}` }
}

export function createCleanupAuthorizationCommandHandler({
  store, grantStore, previewForReference, executeForReference,
  previewIdleForReference = null, executeIdleForReference = null,
  now = () => Date.now(),
}) {
  const guide = 'Agent 只能指引：请由你在输入框直接输入 /hive-cleanup-auth …，模型不能修改或代替确认。'
  return async function handleCleanupAuthorization({ rawInput, agent } = {}) {
    const parsed = parseCleanupAuthorizationCommand(rawInput)
    if (parsed.error) return { kind: 'error', text: parsed.error }
    try {
      if (parsed.action === 'help') return { kind: 'success', text: USAGE + '\n' + guide }
      if (parsed.action === 'show') {
        const policy = store.policy()
        const globalCleanup = resolveActionPolicy(policy, {}, 'cleanup')
        const lines = [
          '清理独立授权策略（修订 ' + store.revision() + '）',
          '全局清理默认：' + (globalCleanup.mode ?? 'manual') + (globalCleanup.forbidden ? '（存在明确禁止规则）' : '') + '；清理独立于开工与正式合入授权。',
        ]
        const overrides = []
        for (const scope of ['space', 'repo', 'task']) {
          for (const [id, entry] of Object.entries(policy[scope] ?? {})) {
            if (entry.actions?.cleanup) overrides.push(`${scope}:${id} cleanup → ${JSON.stringify(entry.actions.cleanup)}`)
          }
        }
        if (overrides.length > 0) lines.push('局部覆盖：', ...overrides.map(line => '· ' + line))
        const activeGrants = (grantStore?.listGrants?.() ?? []).filter(g => !g.usedAt && !g.revokedAt && Date.parse(g.expiresAt) > now())
        if (activeGrants.length > 0) lines.push('有效一次性人工授权：', ...activeGrants.map(g => `· ${g.issueKey} · 预览 ${g.planDigest.slice(0, 12)}… · 到期 ${g.expiresAt}`))
        const recent = (grantStore?.listReceipts?.({ limit: 8 }) ?? [])
        if (recent.length > 0) lines.push('最近清理核权/执行回执：', ...recent.map(r => `· ${r.at} ${r.issueKey} ${r.phase ?? ''} ${r.effect}（${r.reason}）`))
        lines.push(guide)
        return { kind: 'success', text: lines.join('\n') }
      }
      if (parsed.action === 'pending') {
        const activeGrants = (grantStore?.listGrants?.() ?? []).filter(g => !g.usedAt && !g.revokedAt && Date.parse(g.expiresAt) > now())
        const recent = grantStore?.listReceipts?.({ limit: 20 }) ?? []
        const confirms = recent.filter(r => r.phase === 'decision' && r.effect === 'confirm')
        const lines = []
        if (activeGrants.length > 0) lines.push('待使用的人工清理授权：', ...activeGrants.map(g => `· ${g.issueKey} → /hive-cleanup-auth execute ${g.issueKey}（到期 ${g.expiresAt}）`))
        if (confirms.length > 0) lines.push('近期未获授权的清理请求（现场已保留）：', ...confirms.map(r => `· ${r.issueKey} · ${r.reason} → /hive-cleanup-auth preview ${r.issueKey} 后 approve`))
        if (lines.length === 0) lines.push('当前没有待处理的清理授权。')
        lines.push(guide)
        return { kind: 'success', text: lines.join('\n') }
      }
      const ref = parsed.issueKey
      const isIdle = parsed.action.endsWith('-idle')
      const verb = isIdle ? parsed.action.slice(0, -'-idle'.length) : parsed.action
      const previewFn = isIdle ? previewIdleForReference : previewForReference
      const executeFn = isIdle ? executeIdleForReference : executeForReference
      const approveVerb = isIdle ? 'approve-idle' : 'approve'
      const executeVerb = isIdle ? 'execute-idle' : 'execute'
      const previewVerb = isIdle ? 'preview-idle' : 'preview'
      const modeLabel = isIdle ? '开放工单闲置工作树' : '交付后'
      if (verb === 'preview' || verb === 'approve' || verb === 'execute') {
        if ((verb === 'execute' ? typeof executeFn : typeof previewFn) !== 'function') {
          return { kind: 'error', text: `当前宿主未接入${modeLabel}清理入口（${parsed.action}）。` }
        }
      }
      if (verb === 'preview') {
        const p = await previewFn({ reference: ref, agent })
        const lines = [
          `${modeLabel}清理预览（只读） · ${ref} · planDigest=${p.planDigest}`,
          `${isIdle ? '可回收核实' : '交付核实'}：${p.plan.delivery.settled ? (isIdle ? '提交已保存且全部使用者已退出' : '已整体核实') : (isIdle ? '未满足全部闲置安全条件' : '未整体核实')} · 可回收 ${p.summary.reclaimable.length} · 保留 ${p.summary.preserved.length} · 已不存在 ${p.summary.absent.length}`,
          ...p.summary.reclaimable.map(item => `· 可清理 ${item.kind} ${item.issueKey}${item.branch ? '（' + item.branch + '）' : ''}`),
          ...p.summary.preserved.map(item => `· 保留 ${item.kind} ${item.issueKey}：${item.reasons.map(r => r.code).join(', ')}`),
          `当前清理策略判定：${p.authorizationSummary.effect}（${p.authorizationSummary.reason}，mode=${p.authorizationSummary.mode}）`,
          isIdle
            ? '会话处理：开放工单闲置回收保留全部原生会话。'
            : `长期空闲可归档会话：${p.summary.sessions.archivable.length} 个；保留候选：${p.summary.sessions.preserved.length} 个（仅归档执行/审查/仲裁角色会话，排除等待中、置顶保留与普通会话）`,
          `下一步：/hive-cleanup-auth ${approveVerb} ${ref} 后执行 /hive-cleanup-auth ${executeVerb} ${ref}`,
          guide,
        ]
        return { kind: 'success', text: lines.join('\n') }
      }
      if (verb === 'approve') {
        if (!agent?.session?.id) return { kind: 'error', text: '必须在当前原生主会话中由用户直接输入命令确认清理授权。' }
        const p = await previewFn({ reference: ref, agent })
        const resolved = resolveActionPolicy(store.policy(), { repoKey: p.plan.mainKey, issueKey: ref, spaceId: p.plan.spaceId }, 'cleanup')
        if (resolved.forbidden) return { kind: 'error', text: `当前策略明确禁止清理（来源 ${resolved.forbiddenSourceRule}）；禁止优先，不能记录人工授权。` }
        const grant = grantStore.recordGrant({
          issueKey: ref, repoKey: p.plan.mainKey, spaceId: p.plan.spaceId,
          planDigest: p.planDigest, policyRevision: store.revision(),
          source: { kind: 'native-slash-command', command: `hive-cleanup-auth ${approveVerb}`, sessionId: agent.session.id },
        })
        grantStore.recordReceipt?.({
          action: 'cleanup', phase: 'approve', issueKey: ref, repoKey: p.plan.mainKey, spaceId: p.plan.spaceId,
          planDigest: p.planDigest, effect: 'allow', reason: 'manual-grant-recorded', mode: resolved.mode,
          policyRevision: store.revision(), sessionId: agent.session.id, grantId: grant.id,
        })
        return { kind: 'success', text: [
          `已记录 ${ref} 的${modeLabel}一次性人工清理授权（仅绑定当前预览 ${grant.planDigest.slice(0, 16)}… 与策略修订 ${grant.policyRevision}，到期 ${grant.expiresAt}）。`,
          `现场或策略变化、策略禁止时该授权自动失效。执行：/hive-cleanup-auth ${executeVerb} ${ref}`,
          guide,
        ].join('\n') }
      }
      if (verb === 'execute') {
        const r = await executeFn({ reference: ref, agent })
        if (r.status === 'not-authorized') {
          return { kind: 'success', text: `${ref} ${modeLabel}清理未授权（${r.decision.effect}：${r.decision.reason}），现场未清理、会话未归档。\n可先运行 /hive-cleanup-auth ${previewVerb} ${ref} 查看，再 ${approveVerb} 或调整清理策略。\n${guide}` }
        }
        return { kind: 'success', text: [
          `${ref} ${modeLabel}清理完成判定：${r.status}（授权依据 ${r.decision.reason} · ${DISPLAY_MODE[r.decision.mode] ?? r.decision.mode} · 策略修订 ${r.decision.policyRevision}）。`,
          `资源：回收 ${r.reclaimed.length} · 保留 ${r.preserved.length} · 已不存在 ${r.absent.length}`,
          `会话：原生归档 ${r.sessions.archived.length} · 保留 ${r.sessions.preserved.length}（历史保留）`,
          guide,
        ].join('\n') }
      }
      if (parsed.action === 'reject' || parsed.action === 'revoke') {
        const count = grantStore.revokeForIssue(ref)
        grantStore.recordReceipt?.({
          action: 'cleanup', phase: parsed.action, issueKey: ref,
          effect: 'deny', reason: parsed.action === 'reject' ? 'user-rejected' : 'grant-revoked',
          policyRevision: store.revision(), sessionId: agent?.session?.id ?? null, revokedGrants: count,
        })
        return { kind: 'success', text: `已${parsed.action === 'reject' ? '拒绝并撤销' : '撤销'} ${ref} 未使用的人工清理授权 ${count} 条。\n${guide}` }
      }
      return { kind: 'error', text: USAGE }
    } catch (caught) {
      return { kind: 'error', text: String(caught?.message ?? caught) }
    }
  }
}

export function registerCleanupAuthorizationCommand(ctx, deps) {
  return ctx.inject(['commands'], scope => scope.commands.register({
    name: 'hive-cleanup-auth',
    description: 'User-only post-delivery cleanup authorization: preview, one-shot grant bound to preview, execute, revoke and receipts',
    recordInput: false,
    handler: createCleanupAuthorizationCommandHandler(deps),
  }))
}