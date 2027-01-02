import { defineTool } from '@deepseek-ai/dsh-tools'

// Groups control discovery only. Calls retain the original tool, schema and authorization.
const groups = {
  default: 'list_spaces',
  accounts: 'check_accounts',
  status: 'list_spaces query_issue_progress lifecycle list_ready_queue manager_summary_results task_return_batch discovery_status',
  space: 'create_space enable_multi_repo bind_workspace resolve_issue_owner update_owner',
  lifecycle: 'lifecycle pause_space archive_space resume_space unbind_space',
  manager: 'query_issue_progress read_project_map consult_owner takeover_issue plan_iteration',
  'main-issue-session': 'query_issue_progress read_issue_discussion post_issue_discussion record_joint_evidence return_task_result',
  owner: 'query_issue_progress owner_arrange_tasks exchange read_project_map return_task_result',
  execution: 'query_issue_progress exchange register_wait record_work return_task_result',
  review: 'read_review submit_review_round request_review_fix record_work',
  arbitration: 'submit_adjudication read_review record_work',
  assignments: 'owner_split_tasks owner_review_suggestion owner_convert adjust_queue_order executor_suggest_adjustment executor_split_issue',
  followup: 'schedule_followup resubmit_review record_joint_evidence resolve_merge_conflict',
  review_admin: 'start_issue_review replace_reviewer start_adjudication read_review',
  repository: 'generate_repo_description read_repo_check_status configure_repo_checks initialize_repo_descriptions set_repo_description_bind_init',
  settings: 'list_models configure_model configure_discovery discovery_status',
  reports: 'configure_periodic_report periodic_report_status space_work_report',
  coordination: 'verify_dependency coordinate_cancellation reassign_misassignment adjust_inflight_scope adjust_queue_order replace_split_issue',
  recovery: 'recover_issue_execution handover_issue recover_from_ticket recover_work_records continue_issue confirm_stall_stop',
  changes: 'check_external_changes recheck_after_intervention execute_downstream_rework complete_incremental_repair',
  integration: 'register_joint record_joint_evidence declare_no_joint organize_owner_integration decide_merge_conflict resolve_merge_conflict',
  pr: 'create_execution_pr merge_execution_pr settle_integration_merge request_direct_final_pr approve_final_merge merge_approved_final',
  delivery: 'assemble_final_candidate read_delivery_readiness organize_repo_delivery approve_main_delivery deliver_main_delivery settle_main_issue',
  release: 'publish_release deploy_release preview_main_cleanup preview_idle_worktree_cleanup deliver_research',
  records: 'suggestion_evidence propose_suggestion read_work_records record_work read_issue_plan sync_issue_plan',
  participation: 'assign_plan_participants report_participant_result manage_plan_participant inspect_plan_participation',
  resources: 'exclusive_resource',
  handoff: 'owner_task_submit owner_task_status owner_task_execute',
  discussion: 'list_repo_active_issues read_issue_discussion post_issue_discussion',
}
const names = Object.fromEntries(Object.entries(groups).map(([key, group]) => [key, group.split(' ').map(name => 'hive_' + name)]))

export function createHiveCatalog(host, roleFor) {
  // Older registries lack scoped inclusion. Keep their original registration behavior.
  if (typeof host.include !== 'function') return { register: tool => host.register(tool), install() {} }
  const definitions = new Map()
  const requested = new WeakMap()
  const visible = agent => {
    const role = roleFor(agent.session?.id ?? agent.id)
    return [...new Set([...(names[role] ?? names.default), ...(names[requested.get(agent)] ?? []), 'hive_tools'])]
  }
  const source = {
    get(name, agent) {
      if (!definitions.has(name)) return undefined
      if (agent === undefined || visible(agent).includes(name)) return definitions.get(name)
    },
    getAll(agent) {
      if (agent === undefined) return [...definitions.values()]
      return visible(agent).map(name => definitions.get(name)).filter(Boolean)
    },
  }
  const register = tool => {
    if (definitions.has(tool.name)) throw new Error('Duplicate Hive tool: ' + tool.name)
    definitions.set(tool.name, tool)
  }
  return {
    register,
    install() {
      register(defineTool({
        name: 'hive_tools',
        description: 'Load one optional Hive group next step, replacing the previous group. default resets. Space IDs/progress: status. Takeover/plan: manager. Bind: space. Start reviews: review_admin. Resubmit: followup. PR/merge: pr. Read work records: records. Issue discussion/active list: discussion. Recovery: recovery. Participants: participation. Exclusive resources: resources. Async owner handoff/maintenance: handoff. No permission changes.',
        parameters: { group: { type: 'string', required: true, enum: Object.keys(groups) } },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { tools: { type: 'array', required: true, items: { type: 'string' } } } },
          render: (_, value) => [{ type: 'text', text: '下一步可见的 Hive 工具（未派发任务或变更授权）\n' + value.tools.join(', ') }],
        },
        async execute({ group }, { agent }) {
          if (!agent) throw new Error('需要当前会话')
          if (group === 'default') requested.delete(agent)
          else if (Object.hasOwn(groups, group)) requested.set(agent, group)
          else throw new Error('未知 Hive 工具组')
          return { tools: visible(agent) }
        },
      }))
      host.include(source)
    },
  }
}
