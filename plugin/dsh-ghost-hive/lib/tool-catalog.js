import { defineTool } from '@deepseek-ai/dsh-tools'

// Groups control discovery only. Calls retain the original tool, schema and authorization.
const core = ['hive_list_spaces', 'hive_query_issue_progress', 'hive_lifecycle', 'hive_tools']
const groups = {
  space: 'create_space enable_multi_repo bind_workspace resolve_issue_owner pause_space archive_space resume_space unbind_space update_owner',
  manager: 'read_project_map consult_owner takeover_issue plan_iteration list_ready_queue manager_summary_results task_return_batch discovery_status',
  repository: 'generate_repo_description read_repo_check_status configure_repo_checks initialize_repo_descriptions set_repo_description_bind_init read_project_map',
  settings: 'list_models configure_model configure_discovery discovery_status configure_periodic_report periodic_report_status space_work_report',
  owner: 'owner_split_tasks owner_arrange_tasks owner_review_suggestion owner_convert exchange read_project_map adjust_queue_order list_ready_queue return_task_result',
  execution: 'exchange executor_suggest_adjustment register_wait schedule_followup resubmit_review record_work return_task_result resolve_merge_conflict record_joint_evidence',
  coordination: 'verify_dependency coordinate_cancellation reassign_misassignment adjust_inflight_scope adjust_queue_order check_external_changes recheck_after_intervention continue_issue confirm_stall_stop',
  recovery: 'recover_issue_execution handover_issue recover_from_ticket recover_work_records',
  review: 'start_issue_review replace_reviewer submit_review_round read_review request_review_fix resubmit_review start_adjudication submit_adjudication record_work',
  integration: 'register_joint record_joint_evidence declare_no_joint create_execution_pr merge_execution_pr settle_integration_merge organize_owner_integration decide_merge_conflict resolve_merge_conflict',
  delivery: 'assemble_final_candidate request_direct_final_pr approve_final_merge merge_approved_final read_delivery_readiness organize_repo_delivery approve_main_delivery deliver_main_delivery settle_main_issue deliver_research',
  release: 'execute_downstream_rework complete_incremental_repair publish_release deploy_release preview_main_cleanup',
  records: 'suggestion_evidence propose_suggestion read_work_records record_work recover_work_records space_work_report',
  arbitration: 'submit_adjudication read_review record_work',
}
const names = Object.fromEntries(Object.entries(groups).map(([key, group]) => [key, group.split(' ').map(name => 'hive_' + name)]))

export function createHiveCatalog(host, roleFor) {
  // Older registries lack scoped inclusion. Keep their original registration behavior.
  if (typeof host.include !== 'function') return { register: tool => host.register(tool), install() {} }
  const definitions = new Map()
  const requested = new WeakMap()
  const visible = agent => {
    const role = roleFor(agent.session?.id ?? agent.id)
    return [...new Set([...core, ...(names[role] ?? []), ...(names[requested.get(agent)] ?? [])])]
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
        description: 'Show a Hive tool group in this session starting NEXT model step. Replaces the previous optional group. No task or permission changes. For takeover/plan/consult use manager, bind/create use space, models/discovery use settings, PR/merge use delivery. Use default to reset.',
        parameters: { group: { type: 'string', required: true, enum: ['default', ...Object.keys(groups)] } },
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
