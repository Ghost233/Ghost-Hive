import { callerSessionId } from './service.js'

export function createSuggestionToolSpecs({ suggestions }) {
  return [
    {
      name: 'hive_suggestion_evidence',
      description: 'Read real failure/blocker evidence (execution errors, failed review rounds, external-change holds, recovery failures and offline receipt failures) for a repository in a space to spot documentation, environment, tool or Skill gaps. Read-only; proposes nothing and changes nothing.',
      parameters: {
        spaceId: { type: 'string', required: true, description: 'Hive space ID' },
        repository: { type: 'string', description: 'Optional target repository selector (owner/repo, host/owner/repo or workspaceId); required for multi-repo spaces, optional for single-repo spaces' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{
          type: 'text',
          text: `空间 ${value.spaceName} 仓库 ${value.repoKey}：收集到 ${value.evidence.length} 条真实失败/阻塞证据（${value.groups.filter(group => group.recurring).length} 组同类重复模式）。仅作证据参考，不自动创建建议。`,
        }],
      },
      async execute(args, exec) {
        return suggestions.collectEvidence({ spaceId: args.spaceId, repository: args.repository ?? null, sessionId: callerSessionId(exec?.agent) })
      },
    },
    {
      name: 'hive_propose_suggestion',
      description: 'Propose one improvement suggestion (docs, environment, tool or Skill) grounded in REAL evidence keys from hive_suggestion_evidence, for the user to adopt or decline in the inbox. Never auto-installs Skills, never changes configuration, and uses no fixed repetition count threshold. Caller must be the repository owner or space manager, and the space and Hive lifecycle must be active.',
      parameters: {
        spaceId: { type: 'string', required: true, description: 'Hive space ID' },
        repository: { type: 'string', description: 'Optional target repository selector (owner/repo, host/owner/repo or workspaceId); required for multi-repo spaces' },
        category: { type: 'string', required: true, description: 'Gap category: docs (资料), environment (环境), tool (工具) or skill (Skill)' },
        title: { type: 'string', required: true, description: 'Concise suggestion title' },
        proposal: { type: 'string', required: true, description: 'Concrete improvement proposal for the user to evaluate' },
        evidenceKeys: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty list of evidence keys returned by hive_suggestion_evidence that prove the gap' },
        impact: { type: 'string', description: 'Expected impact if the user adopts the suggestion' },
        rationale: { type: 'string', description: 'Why these records indicate a docs/environment/tool/Skill gap' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{
          type: 'text',
          text: value.created
            ? `已提出改进建议 ${value.suggestion.id}（${value.suggestion.categoryLabel}，引用 ${value.suggestion.evidenceCount} 条真实记录），已进入收件箱待用户采纳或不采纳；未修改配置、未安装 Skill。`
            : `未重复创建建议：相同证据与类别的建议 ${value.suggestion.id} 已存在（当前状态 ${value.suggestion.status}）。`,
        }],
      },
      async execute(args, exec) {
        return suggestions.propose({
          spaceId: args.spaceId, repository: args.repository ?? null, category: args.category,
          title: args.title, proposal: args.proposal, impact: args.impact ?? null, rationale: args.rationale ?? null,
          evidenceKeys: args.evidenceKeys, sessionId: callerSessionId(exec?.agent),
        })
      },
    },
  ]
}