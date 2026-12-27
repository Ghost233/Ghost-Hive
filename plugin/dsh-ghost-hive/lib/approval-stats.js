// Public entry for Ghost-Hive approval statistics (#112 / M6).
export {
  MAX_COMMAND_CHARS,
  classifyCommand,
  classifyToolCall,
  isSensitiveCommand,
} from './approval-stats/parse.js'
export {
  APPROVAL_STATS_WINDOWS,
  APPROVAL_STATS_WINDOW_MS,
  APPROVAL_STATS_SORTS,
  DEFAULT_APPROVAL_STATS_WINDOW,
  DEFAULT_APPROVAL_STATS_SORT,
  HISTORY_RETENTION_DAYS,
  HISTORY_RETENTION_MS,
  UNOBSERVABLE_ITEMS,
  aggregateApprovalStats,
  normalizeApprovalStatsOptions,
} from './approval-stats/aggregate.js'
export { collectApprovalStats } from './approval-stats/collect.js'
