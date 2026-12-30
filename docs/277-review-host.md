# Ghost Hive #249 / #277 G8 独立审查与仲裁宿主补验报告

> **Timeline**：`tree=tree-1166c7f66a853b46` · `tasks=hostreview` · `task-193`
> **固定产品基线**：`6c1241853e78`（未修改 `plugin/dsh-ghost-hive/**`、`scripts/hive-timeline-isolation-probe/**`、`scripts/h217-resolve-hooks.mjs`）
> **工作树基线 HEAD**：`48e0ba5b25381a928d2b8b5f470f08e1904ce97a7e51de4c42e0be84abcd1e9d`
> **环境版本**：Ghost DSH Station `1.3.0` / DSH `0.4.0-rc.1` / Timeline `0.4.0-rc.1` / Scope `0.4.0-rc.1` / Node `v24.22.3`（`darwin arm64`）
> **状态**：`partial`（默认六阶段独立运行通过，`g8Executed=false` 且明确标记 `not-run`；显式 `--review` 严格执行 G8 并在 `NESTED_SANDBOX_UNAVAILABLE` 处 fail-closed 退出 `1`，未放行、未关闭任何业务门禁）

## 1. 交付文件与最小改动

- 新增 [277-review-mock.mjs](../scripts/fixtures/277-review-mock.mjs)：面向 G8 的确定性本地受控模型处理模块，处理 `[HIVE-277-DEV-CANDIDATE]`、`[HIVE-REVIEW]`、`[HIVE-REVIEW-FIX ...]`、`[HIVE-ADJUDICATION]`、`[HIVE-277-LINEAGE-FORK-NEGATIVE]` 五类触发标记，并用既有 `holdGate` 机制支持无竞态负向测试。
- 新增 [277-review-host.mjs](../scripts/fixtures/277-review-host.mjs)：
  - 导出共享脱敏函数 `sanitizeText` / `sanitizeEvidence`（覆盖 URL `?token=`/`&token=`、`Bearer`、常见 header/key 令牌、`gh*` 与 `sk-*`、`/private/var/folders/`、`/var/folders/`、`/tmp/`、精确 `tempDir` 与 `realpath`、精确 `homeDir` 及 `/Users/<user>`/`/home/<user>`）。
  - 在组合入口阶段 6 后按显式 `--review` 挂接 G8 全流程（真实临时 Git 候选提交 `c1/c2/c3`、原生前台 `[HIVE-TEST]`、独立性/血缘 fork 负向校验、技术故障与重复回执不累计校验、三次正式不通过只触发一次自动仲裁、公开记录核对、原生主管输入次数与脚本直调边界记录）。严禁直接写内部台账伪造结果。
  - 失败轨迹写入白名单字段 `resultKind`（不落原始工具输出文本），并经 `sanitizeEvidence(..., { tempDir })` 脱敏。
- 最小修改 [277-combined-host.mjs](../scripts/fixtures/277-combined-host.mjs)：新增只读 `/review-state`（含 `review-pool.json` 快照）、`/session-bash-results`、`/lineage-fork`（原生 `ctx.subagents.startActivation({ provider: 'fork' })`）与 `/review-prompt`（`requestId` 前缀 `h277r-script-*`，与主管人工输入 `h277c-user-turn-*` 分离）；`/turn-counts` 同步区分 G8 通知类别。
- 最小修改 [277-combined-mock-llm.mjs](../scripts/fixtures/277-combined-mock-llm.mjs)：引入并委托 `decideReview` 处理阶段 7 触发，不改变阶段 1–6 分支。
- 最小修改 [run-277-combined-host.mjs](../scripts/run-277-combined-host.mjs)：
  - 默认运行（无 `--review`）保持原六阶段独立可复跑，明确输出 `mode="combined-default"`、`g8Executed=false`、`g8Status="not-run"`，绝不将 G8 报为通过。
  - 显式 `node ./scripts/run-277-combined-host.mjs --review` 执行阶段 7 G8，保留严格 fail-closed 非零退出。
  - **源头脱敏修复**：移除 `FAIL_FILE` 中原始 `hostLogTail` 持久化（改为仅含 `persisted: false, lineCount, hasError, hasSandboxUnavailable` 的 `hostLogSummary`）；`ghCallsSummary`、`mockRequestsSummary`、`lastStateSummary`、`lastSessionsSummary`、`lastBoardSummary` 均改用白名单摘要并经 `sanitizeEvidence(..., { tempDir: temp })` 落盘；`OUT_FILE` 与 `main().catch` 错误输出同样经脱敏处理（如消除 `ticketHandoverReadOnly.excerpt` 中的临时路径）。

## 2. 实际执行命令与退出码

| 命令 | 退出码 | 结果摘要 |
| --- | ---: | --- |
| `node --check scripts/fixtures/277-review-host.mjs && node --check scripts/run-277-combined-host.mjs` + 脱敏函数自检 | `0` | 语法检查通过，`SANITIZE_SELF_TEST_OK`（令牌、Bearer、`x-probe-token`、`sk-*`、临时路径、用户目录均被脱敏）。 |
| `node ./scripts/run-277-combined-host.mjs --review` | `1` | 阶段 1–5 `VERIFIED`、阶段 6 只读接管执行完成；阶段 7 在首个真实阻断 `NESTED_SANDBOX_UNAVAILABLE` 处严格 fail-closed 退出。清理：`tempRemoved=true`、`ownedProcessesExited=true`、`pageClientsUsed=0`。 |
| `node ./scripts/run-277-combined-host.mjs`（默认六阶段） | `0` | `mode="combined-default"`、`g8Executed=false`、`g8Status="not-run"`、`mgrHumanTurnsDuringScenario=1`、`ghCalls=89`、`unexpectedCalls=0`、`uniquePlanComments=1`、`totalIssueComments=2`、`managedTimelineLeaks=0`、`plainHasTimeline=true`。 |
| `node --test tests/adjudicate.test.mjs tests/review/public-record.test.mjs`（前序同基线） | `0` | 参考单元/端到端套 `34/34` 通过（`28.4s`），未替代嵌套真实宿主 G8 补验。 |
| `/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true`（前序环境探针） | `0`（内部 `EXIT=71`） | `sandbox-exec: sandbox_apply: Operation not permitted`，确认当前 macOS Seatbelt 会话禁止嵌套 `sandbox_apply`。 |

## 3. 脱敏证据位置与泄漏扫描

- 默认六阶段结果：[277-combined-host.json](./evidence/277-combined-host.json)（`passed=true`、`mode="combined-default"`、`g8Executed=false`、`g8Status="not-run"`）
- 组合宿主 `--review` 失败快照：[277-combined-failure.json](./evidence/277-combined-failure.json)（`passed=false`、`mode="combined+review"`、`g8Executed=true`、`hostLogSummary.persisted=false`）
- G8 最小失败轨迹：[277-review-host-failure.json](./evidence/277-review-host-failure.json)（`passed=false`、`status="blocked"`）

| 文件 | `queryToken` | `bearer` | `sk` | `ghToken` | `tempPath` | `homePath` | `usersPath` | `hasHostLogTail` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `277-combined-host.json` | `0` | `0` | `0` | `0` | `0` | `0` | `0` | `false` |
| `277-combined-failure.json` | `0` | `0` | `0` | `0` | `0` | `0` | `0` | `false` |
| `277-review-host-failure.json` | `0` | `0` | `0` | `0` | `0` | `0` | `0` | `false` |

> 说明：`docs/evidence/` 在仓库 `.gitignore` 中，上述相对链接在当前工作树可直接打开；扫描未打印任何匹配原值。

## 4. 首个阻断原因与附带发现

### 4.1 首个阻断：`NESTED_SANDBOX_UNAVAILABLE`（宿主环境边界）

- 发生阶段：`phase7-1-dev-candidate-c1`
- 现象：临时 DSH `0.4.0-rc.1` 子宿主中，`dev` 在真实模型回合内先后发起两次原生 `bash` 工具调用（提交候选 `c1`、执行 `# [HIVE-TEST]`），均返回 `SandboxUnavailableError`（`code: "SANDBOX_UNAVAILABLE"`），证据 JSON 仅保留结构化类别 `resultKind: "SANDBOX_UNAVAILABLE"`。
- 复核结果：临时仓库提交保持起点未动（`initial === c1 === b15b8bd6340d763b25f2211ee0887624640258fc`，`c1Moved=false`），没有产生真实候选提交或 `[HIVE-TEST]` 观测记录。
- 未绕过门禁：未切换权限模式或 `danger-full-access`，未直接写 Git 或内部台账伪造候选或测试引用。

### 4.2 附带发现的固定产品 schema 缺陷（另一工作树负责修复，本树未改 `plugin/`）

- `review-pool.json` 显示：自动送审协调器先登记了 `auto: true`、`kind: "initial-review"`、`status: "queued"`、`deferred: true`、`deferReasonCode: "CANDIDATE_UNCHANGED"` 的条目。
- 在该条目仍为 `queued` 时，主管会话调用 `hive_start_issue_review`（`selfReview`、`lineageFork`、`rev1`），`plugin/dsh-ghost-hive/index.js:5839` 返回 `record: null`，被 DSH `0.4.0-rc.1` 输出校验拒绝为 `Error: tool "hive_start_issue_review" returned invalid output: "value.record" must be an object`（同模式亦见 `index.js:5845, 5847, 6423, 6430, 6477`）。
- **严格归因**：`selfReviewRejected` 与 `lineageForkReviewRejected` 均命中该输出 schema 报错而非独立性拒绝，在 JSON 中标记 `rejected: false, hitOutputSchemaError: true`，**未**误计为独立性门禁通过。原生 `fork` provider 可用（`lineageForkAvailable=true`，子会话 `310e336e-6682-4137-bcf1-3ef690f7579a`）。

### 4.3 已实际确认的负向保护

- `prematureAdjudicationRejected`：`hive_start_adjudication` 返回 `Error: 可信台账没有根计划条目；不能证明执行范围完整，零写。`（fail-closed，零写）。
- 公开记录未污染：阶段 7 尝试期间新增 Issue 评论 `0` 条，总评论维持 `2` 条，`uniquePlanComments=1`。

## 5. 原生主管业务输入次数、模型与脚本直调边界

| 指标 | 实测值 |
| --- | --- |
| 主管人工输入（阶段 7 前 / 后 / 增量） | `2 / 2 / 0`（阶段 7 零新增人工输入） |
| `dev` 人工输入 / 脚本触发 `h277r-script-*` | `0 / 1` |
| 阶段 7 脚本直调动作（`scriptDirectActionsCount`） | `5` |
| 阶段 7 期间 `gh` 调用数 | `19`（无新增评论写操作） |
| 内部台账直写次数 | `0` |
| 真实远端 GitHub / 真机 / 模拟器 / 浏览器 / 日用服务 | 未使用（本地回环临时真实 DSH + 受控本地模型 + 临时 Git + 假 `gh`） |

## 6. 当前可达与未达范围

- **已实证**：默认六阶段独立运行绿灯（显式标记 `G8 not-run`）；`--review` 模式下 G8 真实执行并在 `NESTED_SANDBOX_UNAVAILABLE` 处 fail-closed；源头脱敏修复后三份证据文件零令牌/零临时路径/零用户目录/无 `hostLogTail`；原生 `fork` 血缘子会话创建；`hive_start_adjudication` 提前调用零写拒绝；阶段 7 主管人工输入增量 `0`；无残留进程。
- **受阻未完成**：真实 `c1/c2/c3` 提交与原生 `[HIVE-TEST]` 观测、独立性与脏树/未变候选/过期测试引用/错审者/缺轴/伪造引用/重复回执/第四轮拒绝、三次正式失败只触发一次自动仲裁与独立只读仲裁提交（`mergeAuthorized=false`）、三次审查 + 一次仲裁独立公开评论追加。
- **本批明确不做**：G3（拆单/替单子工单创建与变更 API）、真实远端 GitHub PR 合并与分支保护、修改固定产品基线 `6c1241853e78`。

## 7. 复跑说明

- 仅复跑原六阶段（明确不执行 G8）：`node ./scripts/run-277-combined-host.mjs`
- 显式执行 G8（严格失败退出，需非嵌套 Seatbelt 且允许 `sandbox-exec` 的宿主，并配合产品侧修复 `value.record` schema 问题）：`node ./scripts/run-277-combined-host.mjs --review`
