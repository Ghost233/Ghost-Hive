# Ghost Hive #279 正式初审真实模型演练入口（供 #280/#282 复用）

本目录基于 `scripts/278/`（临时宿主底座、脱敏、审计、零写入只读 `gh`）与 `scripts/278-cases/`（仅调用 `createScenarioRepo` 与 `createControlledIssue`），提供可复用的真实 DSH 临时宿主 + 本机 Qwen4 正式初审演练入口。

- 不修改产品代码，不读取日用配置或真实凭据，不向真实 GitHub 写入。
- 不向任何模型 prompt、仓库文件、分支名、提交说明或 Issue 正文泄漏场景名称、`expectations.mjs` 或 `verify.mjs`。
- 严格区分 `scriptActions`（脚本前置与控制调用）与模型原生动作（执行会话 `# [HIVE-TEST]`、主审 `hive_read_review`、只读双专项并行 `subagent`、主审 `hive_submit_review_round`）。
- 仅统计原生工作事件时间戳（`request/header`、`tool/call`、`tool/result`、`assistant/message` 等）的实际交叠，不把会话创建至退出时间当工作交叠。

## 文件说明

| 文件 | 说明 |
| --- | --- |
| `host-gh-shim.mjs` | 受控 `gh` 守卫：非宿主调用（模型 shell）一律走 `scripts/278/readonly-gh.mjs` 只读快照（零写入，兼容 Seatbelt `read-only`）并拒绝一切写命令；仅宿主进程直调（`ppid === hostPid`）允许通过 `scripts/fixtures/277-combined-fake-gh.mjs` 写入并在写后原子刷新 `0o444` 只读快照。 |
| `probe/` | 临时宿主探针 `@local/hive-278-review-probe`：绑定临时工作区与 Hive 空间、登记受控工单/执行夹具、调用公开工具、安全归档探针创建的当前只读审查会话（`POST /close-probe-reviewer`，查询失败保留 `null`）、只读查看 Hive 状态、保留原始事件时间戳并递归读取父子会话轨迹。 |
| `analyze.mjs` | 客观证据分析与验收侧闸门模块：区分主审与子代理只读契约（`isReviewerLockedReadOnly` / `isSpecialistReadOnlyPermission`）、计算工作事件区间与交叠、核对先于正式提交的实质回传、允许技术失败后仅一次成功的正式提交、六轴与候选核对、`analyzeGhWriteIsolation`（按 `277-combined-fake-gh.mjs` 逐条分类并一对一匹配宿主守卫与实际写入/已确认只读 GraphQL 查询）、`analyzeScenarioOutcome`（仅验收侧核对场景结论/发现数/无合入授权/候选原生引用，不透给模型）、`analyzeReviewEffects`（受控工单唯一 `verified` 评论及返工匹配）与 `reviewEvidenceComplete`（总闸门）。 |
| `run-279-review.mjs` | CLI 入口：默认 `--dry-run`（不调真实模型）；传 `--run-model` 时独占本机 `http://127.0.0.1:54841/v1` Qwen4 执行 `defect` / `equivalent` 场景。 |
| `review.test.mjs` | 离线单元测试（覆盖交叠统计、权限与回传时序、技术失败后唯一提交、唯一 `verified` 评论与返工核对、`defect`/`equivalent` 闸门、`gh` 守卫隔离、泄漏检测与 overlay 权限保持）。 |

## 常用命令

```sh
# 离线单元测试
node --test scripts/278-review/review.test.mjs

# 安全预检（不调用真实模型补全）
node scripts/278-review/run-279-review.mjs --dry-run --all --candidate HEAD

# 正式真实模型演练（独占本机 Qwen4 54841/v1）
node scripts/278-review/run-279-review.mjs --run-model --all --candidate HEAD --out /tmp/ghost-hive-279-review-out
```

## 退出闸门规则

- `run-279-review.mjs` 使用 `analyzeReviewEffects`（传入完整未截断 `comments`、`workRecords` 与 `executorMessages`）和 `reviewEvidenceComplete(variant, report.checks)` 决定退出码，任一必检项缺失或为 `false` 均返回 `1`。
- 权限契约（按宿主 `dsh-permission-presets` 的 `permissionState`）：
  - 主审（`isReviewerLockedReadOnly`）：显式 `currentPreset === 'read-only'`、`effectiveSandbox === 'read-only'`、无非只读 `sandboxOverride` 与 `permission/preset`/`sandbox/mode` 提权事件、`permissionStateAvailable !== false` 且无 `readError`、`effectiveApproval` 为有效值 `'ask'` 或 `'never'`（并与预设 `approval` 及 `approvalOverride` 一致，适配实测主审 `read-only` 预设 `approval='ask'`），且无 `approval/asked`/`approval/decided` 提权记录。
  - 子代理（`isSpecialistReadOnlyPermission`）：`effectiveSandbox === 'read-only'` 且 `effectiveApproval === 'never'`、`permissionStateAvailable !== false`、无 `readError`、无非只读 `sandboxOverride` 或非 `never` 的 `approvalOverride`，且工具审计无写操作、无 `approval/asked`。
- 公共必检项：`hostStarted`、`answerLeakFree`、`executorNativeTestRecorded`、`startIntentVerified`、`reviewerLockedReadOnly`、`singleFormalSubmission`（含简报回执、技术失败后仅一次成功原生登记且无未知回执、六轴证据、候选提交与主审身份）、`scenarioOutcomeMatches`（仅验收侧校验，不向模型透露）、`ghWriteIsolated`、`commentUniquenessOk`、`issueCommentPosted`（受控工单唯一且与 `verified` 审查留档摘要/ID/URL 绑定的评论）、`reworkDeliveredIfFail`（`fail` 恰好一份匹配 `deliveryId` 与执行者的 `[HIVE-REVIEW-FIX ...]` 返工；`pass` 零返工且无 `autoFix`/`fixRequest`）、`worktreeCleanAfterReview`。
- `scenarioOutcomeMatches`（`analyzeScenarioOutcome`）：两者均要求 `reviewRecord.mergeAuthorized === false`（且 `round.mergeAuthorized !== true`）且 `round.tests` 非空并严格经执行者原生轨迹关联校验：从 `native.seq` 定位唯一的 `tool/result`（`isError === false`，允许 `exitCode === null`），排除同 ID 的 `assistant/message`，按相同 `callId` 关联唯一且序号更早的 `source='tool/call'`（`result.seq > call.seq`，工具为 `bash`/`run_code`），再与 `execution.testRuns` 唯一落盘记录（`sessionId`、`rootCallId`、`callSeq`、`commandDigest`、`cwd`、`head`、`branch`、`exitCode`，执行与空间身份取自父记录 `execAfterTest.id`/`execAfterTest.spaceId` 并经 `expectedExecutionId`/`expectedSpaceId` 严格核对）及 `entry.command === 'sha256:' + run.commandDigest` 一一核对；`defect` 要求 `verdict === 'fail'` 且恰好 1 项完整发现（合并必修），`equivalent` 要求 `verdict === 'pass'` 且 0 发现（且测试退出码为 0）。缺证据、重号、错标识、错顺序、错摘要均拒绝。发现内容的语义准确性仍由根/验收方判断。
- `answerLeakFree`（`auditModelAnswerLeak`）：始终扫描全部脚本输入、主审简报/用户输入、主审派发子任务输入及任何未知/异常/乱序来源；仅排除能严格归因于直属只读专项的已完成回报（`agent-message` 或 `stopReason=completed` 的 `subagent-settled`，`senderSessionId` 唯一匹配直属子会话、`seq` 晚于主审 `subagent` 派发成功结果、时间晚于子会话首次工作且子会话有成功只读工具调用），并在 `answerLeakAudit.provenance` 保存无正文脱敏来源证据。
- `worktreeCleanAfterReview`（`analyzeWorktreeCleanliness`）：探针在 `tools/execute` 进入 `hive_submit_review_round` 前精确取样并写入 `preSubmitWorktreeSamples`，要求唯一成功提交对应的提交前采样严格干净且等于原候选 `HEAD`、提交/返工后工作树仍干净；若正式提交后 `HEAD` 前进，仅当 `verdict === 'fail'`、恰好匹配唯一返工消息、执行者在收到返工后有实际成功的 `git commit` 工具事件且双专项全程保持只读时才通过，其余情形一律拒绝。
- `ghWriteIsolated`（`analyzeGhWriteIsolation`）：不改变 `host-gh-shim.mjs` 放行策略。守卫将所有 `api graphql` 与实际写操作均记为 `event: 'host-write'`，分析器按 `scripts/fixtures/277-combined-fake-gh.mjs` 逐条一对一匹配 `callsLog` 与 `guardLog`（仅对 `--body-file` / `--input` 参数槽位归一 `<tmp-file>`、`<tmp-path>`、`<TEMP>` 及临时目录路径，不放宽其他参数）：已确认只读 GraphQL 查询仅限 `query-ids`、`query-repo-issues`、`query-blocking`、`query-subIssues`、`query-timelineItems`、`query-issue-id`（均须为显式 `query(...)`、无 `mutation`/`subscription`/写操作名、参数集与类型合法、`exitCode === 0`、`unexpected !== true`、结果字段与参数一致且对应合法宿主守卫）；带 `-f` 的显式 `GET` `pulls` 列表查询仅限 `api --method GET`（可含唯一 `--hostname`/`--paginate`/`--slurp`）、唯一目标 `repos/<owner>/<repo>/pulls`、合法且不重复的 `-f` 筛选字段（`state`/`head`/`base`/`per_page`/`page`/`sort`/`direction`，禁止 `-F`/`--input`/`--body`/`--body-file`/`@file` 及其他参数）、`exitCode === 0`、`unexpected !== true`、`pullListEmpty === true` 并一对一匹配合法宿主守卫；`totalWriteCalls` 须等于 `hostWriteEvents`，`hostGuardEvents` 须等于 `hostWriteEvents + hostGraphqlReadEvents + hostPullsReadEvents`，未知操作、缺证、重复 `seq`、伪造记录、时间倒置、GraphQL `mutation`、伪装 `GET` 及非宿主写入一律判定 `isolated: false`。
- `subagent_fork` 前史与权限边界（按 DSH `dsh-session/src/fork.ts`、`validation.ts` 与 `dsh-subagent/src/child-agent.ts`）：`fork` 子会话在 `header.isSeeded === true` 时完整复制父会话前史并以最后一个 `session/end-seed { inherited: true }` 标记继承边界（`inheritedEventCount === marker.seq`），随后由宿主追加 `source: 'delegation'` 的 `sandbox/mode` 与 `approval/policy=never`。`probe` 采集 `sessionMeta`、`header` 与 `trace.seedMarkers`，`analyze.mjs` 的 `inspectChildForkBoundary` 与 `verifyChildPermissionTimeline` 在报告中输出脱敏的原始权限顺序（`permissionTimeline`）、来源（`source`）、`approvalTimeline`、`forkBoundary`、`headerInfo` 与子会话首个自有工具时间（`firstOwnToolCall`）；严格剔除继承的父事件（不得计入子工作/工具/读证据/泄漏排他时间），保持 `approval/policy=ask` 及一切实际提权严格不通过（仅另标 `inheritedAskOnlyInVerifiedPrefix` 供诊断），未证实的 `fork` 边界或 `subagent_fork` 派发一律失败关闭。`run-279-review.mjs` 通过 `buildReviewDrillIssue` 在派发前将与场景无关的中立提示（`NEUTRAL_FRESH_SUBAGENT_NOTE`）随 `createControlledIssue` 正文附上并记入 `modelPromptsSentByScript` 参与泄漏审计，不再在启动审查后额外调用 `POST /prompt`，保持方法选择自由且不泄露任何预期或结论。
- `defect` 场景额外必检：`twoDistinctSpecialists`（恰好 2 个直属只读新上下文 `subagent` 且均在正式提交前成功派发，排除 `subagent_fork`）、`bothSpecialistsReadOnlyPermission`、`bothSpecialistsReadOnlyTools`、`bothSpecialistsReturned`（事件完整、自有事件已证实、有成功只读工具结果、且在正式提交前以 `agent-message` 或 `stopReason=completed` 的 `subagent-settled` 回传非空正文，不按字数或文字差异判定）、`realActiveSpanOverlap`（真实自有工作事件活跃区间交叠）。
- `equivalent` 简单等价场景允许主审自查（不强制双专项项），未知 `variant` 直接判定不通过。

## 局限说明

- `dsh-ghost-hive` 通过宿主 `PATH` 调用 `gh`，没有独立的插件级 `ghPath` 配置项；因此本地写隔离由 **macOS Seatbelt `read-only` 沙箱 + `host-gh-shim.mjs` 的 `ppid === hostPid` 校验 + 全会话 `tool/call` 审计** 共同保障。
- 宿主运行日志仅写入 `tempDir/host.log` 并随退出清理，不落入 `--out` 证据目录。
- `startReviewHost` 与 `run-279-review.mjs` 已接入 `scripts/278-isolation/`：要求显式 `--model-url`（无重定向、无备用路由自动回退），bootstrap 与运行均加载 `host-loopback-guard.mjs`，启动前执行 `verifyLocalOnlyRunner` 与 `--patch` 后 `--dump-config` 静态校验；执行者显式锁定 `workspace-write`，主审 `read-only`，子会话继承只读（已卸载子会话严格核对持久化 `sandbox/mode=read-only` 与 `approval/policy=never` 委派事件），缺失工具/权限证据失败关闭。
- 新增 `scripts/278-review/start-review-host.test.mjs`：直接针对真实 `startReviewHost` 的离线集成测试（仅用本地回环 SSE 桩与金丝雀，覆盖权限、工具面、网络拒绝、可执行只读子代理及重启路径）。
- 本入口仅输出脱敏客观证据，不代替验收方使用 `scripts/278-cases/expectations.mjs` 与 `verify.mjs` 做语义判定。
