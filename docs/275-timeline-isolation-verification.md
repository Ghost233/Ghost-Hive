# Ghost-Hive #275 托管会话独立停用 Timeline 可行性验证

日期：2026-12-29（基线提交 `7b040d9d325546f7963e732d570e771a63287c0755c2439aec4f6d1621748885`，分支 `issue/275-h249-275`）。
仅在隔离临时 `DSH_HOME` / `profile` 中启动已安装真实 DSH Host，全局启用 `@deepseek-ai/dsh-timeline` 并用本地回环 OpenAI-compatible 模型替身抓包验证；未改动日用配置、宿主安装、主 checkout 或其他工作树，未提交、未推送。

## 宿主版本与公开入口

- Ghost DSH Station：`1.3.0`（`@deepseek-ai/dsh` `0.4.0-rc.1`）
- `@deepseek-ai/dsh-timeline`：`0.4.0-rc.1`（`reminderIterations: 1`，`reportsEnabled: true`，`intervalMs: 60000`，`allowTodo: false`）
- Node.js：`v24.22.3`
- 现有公开入口核查：
  - `@deepseek-ai/dsh-timeline` **没有**按会话停用配置开关或opt-out API（`config.ts` 仅提供全局 `reportsEnabled`、`allowTodo`、`reminderIterations` 等；`index.ts` 全局注册 `timeline:planning`、`timeline:state`、`timeline:maintenance` 与 5 个 `timeline_*` 工具，且不检查 `owns(agent)`）。
  - `@deepseek-ai/dsh-system-prompt` 与 `@deepseek-ai/dsh-tools`（在 `agent.ctx` 作用域内）：可覆盖 `timeline:planning` / `timeline:state` / `timeline:maintenance` 为空文本，并用 `restrict` + `guard` 隐藏与拦截 5 个 `timeline_*` 工具。
  - `timeline/installation` Cordis 作用域事件（声明于 `dsh-timeline/lib/types/delegation.d.ts`）：`dsh-timeline` 内部通过 `planningOwner(ctx)` 判定 `owns(agent)`，该谓词控制 `todo_write` 屏蔽、`timeline/priority` 提醒、stale 迭代计数与定时报告（`reports.ts:98,116,388`）。**注意**：该事件原意是支持嵌套 Timeline 安装，不是专门的「停用 Timeline」公开 API。
  - 历史读取入口：`ctx.timeline.stateOf(session)` 与 `ctx.sessionProjections.stateOf(session, 'timeline')`。

## 同宿主四类并发会话实测对比（`2026-12-29T04:50:23.773Z`）

| 观测项 | `ordinary`（普通对照） | `managedPublicOnly`（仅 systemPrompt + tools） | `managedInstallationClaim`（叠加 `agent.ctx.on('timeline/installation')`） | `managedHistorical`（先普通建树，再切换托管） |
| --- | --- | --- | --- | --- |
| 规划提示词 `timeline:planning` | 有 | 无 | 无 | 切换后新增部分无；历史前缀保留，并收到撤回提醒（见下） |
| 状态上下文 `timeline:state` | 有 | 无 | 无 | 切换后无新增 |
| 维护提醒 `timeline:maintenance` | 有 | 无 | 无 | 切换后无新增 |
| 可见 `timeline_*` 工具 | 5/5 全部可见 | 0/5 | 0/5 | 切换后 0/5 |
| 直接调用 `timeline_tree` | 正常建树（1 棵） | 被 `TIMELINE_DISABLED_FOR_MANAGED` 拦截 | 被 `TIMELINE_DISABLED_FOR_MANAGED` 拦截 | 切换后被 `TIMELINE_DISABLED_FOR_MANAGED` 拦截 |
| `todo_write` 可见 / 执行 | 被 Timeline 屏蔽（`Timeline replaces Todo`） | **仍被屏蔽（泄露）** | 可见且成功执行 1 次 | 切换后可见且成功执行 1 次 |
| `timeline/priority` 优先级提醒 | 注入（wire 可见） | **仍注入（泄露）** | 未注入（wire/session 均为 0） | 切换后未注入（wire/session 均为 0） |
| 历史树可读性（`timeline.stateOf` & `sessionProjections.stateOf`） | 可读（1 棵） | 可读（1 棵） | 可读（1 棵） | 切换后可读（1 棵） |

- 并发回归：所有托管会话完成隔离后，再次向 `ordinary` 会话发送 `ORD_POST_ISO` / `ORD_POST_TODO`，`postIsolationOrdinaryIntact = true`（规划提示词、状态、提醒、5 个 `timeline_*` 工具均保留，`todo_write` 仍按普通会话语义被屏蔽）。
- 历史撤回实证：`managedHistorical` 切换后的首轮请求中，DSH `system-prompt` 经 `pi-ai` `in-history` 机制下发了精确撤回消息：
  `<system-reminder>\nThe earlier instructions from timeline:planning no longer apply.\n</system-reminder>`

## 真实 60 秒定时报告周期实测（T05，`2026-12-29T06:47:14.356Z` → `06:48:24.330Z`）

在本地集成工作树（基线 `1acdd3f` + `c95c54c`）中，使用同一真实隔离 DSH Host（Ghost DSH Station `1.3.0` / `@deepseek-ai/dsh` `0.4.0-rc.1` / `@deepseek-ai/dsh-timeline` `0.4.0-rc.1` / Node `v24.22.3`、`reportsEnabled: true`、`intervalMs: 60000`）与本地模型桩，对四类并发会话同时发送 `[PROBE_HOLD_TIMER]`（先 `probe_hold(300)` 建立可上报 `snapshot`，再持续 `probe_hold(68000)` 保持 `running` 跨过完整 60s 定时器周期，窗口墙钟耗时 `69974ms`）：

| 观测项 | `ordinary`（正对照） | `managedPublicOnly`（仅公开接口） | `managedInstallationClaim`（叠加作用域声明） | `managedHistorical`（切换后） |
| --- | --- | --- | --- | --- |
| 工具活动增量 `toolDelta` | +2（6 → 8） | +2（3 → 5） | +2（2 → 4） | +2（4 → 6） |
| 持续 `running` 保持时长 | `68000ms` | `68029ms` | `68027ms` | `68027ms` |
| Wire 报告请求（`mock-requests.jsonl`） | 1（seq 44，`06:48:14.430Z`，`ORD_RPT`） | **1（seq 45，`06:48:14.435Z`，`PUB_RPT`，泄露）** | 0 | 0 |
| `plugin:timeline/request` 实时事件 | 1 | **1（泄露）** | 0 | 0 |
| `plugin:timeline/report` 实时事件 | 1（`source: model`） | **1（`source: model`，泄露）** | 0 | 0 |
| `plugin:timeline/failure` 实时事件 | 0 | 0 | 0 | 0 |
| `timeline.stateOf` / `sessionProjections.stateOf` 报告数 | 1 / 1（`report-f51b848b22674f5e`，`+60077ms`） | **1 / 1（`report-d27fd076050c4b8a`，`+60081ms`）** | 0 / 0 | 0 / 0 |

- 本次并发回归同时确认 `postIsolationOrdinaryIntact = true`，T01–T05 全部 `PASS`，`PUBLIC_ONLY_TIMED_REPORT_LEAK: true`，`VERDICT: feasible-with-scoped-installation-claim`。
- `managedPublicOnly` 不仅泄露 `todo_write` 屏蔽与 `timeline/priority` 提醒，也真实触发并持久化了 60s 定时报告；叠加 `agent.ctx.on('timeline/installation', ...)` 后，新托管会话与历史切换会话在同样 68s 可触发活动期内均为 0 报告 / 0 请求 / 0 失败。
- 独立证据目录（`.gitignore` 忽略）：`docs/evidence/timeline-isolation-host-timer/summary.json`、`docs/evidence/timeline-isolation-host-timer/raw/{mock-requests.jsonl,inspections.json,host.log}`。

## 结论与未决限制（供 #276 决策）

- **判定**：`feasible-with-scoped-installation-claim`（**不**等于「仅凭公开停用开关即可放行」）。
  - **仅用公开 `dsh-system-prompt` + `dsh-tools` 接口**：**不足以隔离**，仍会泄露 `todo_write` 屏蔽、`timeline/priority` 优先级提醒注入以及 60s 定时报告（`PUBLIC_ONLY_TIMED_REPORT_LEAK: true`）。
  - **叠加 `agent.ctx.on('timeline/installation', ...)` 作用域声明**：在同一真实 DSH Host 上可完整隔离所有已观测到的规划要求、工具、维护提醒、`todo_write` 屏蔽、优先级提醒与单周期 60s 定时报告，同时保留普通会话行为与历史树可读性。
- **可复现限制与风险（不能隐瞒）**：
  1. `@deepseek-ai/dsh-timeline` `0.4.0-rc.1` 缺少正式的按会话停用开关/API；`timeline/installation` 依赖宿主内部所有权事件语义，未来 DSH 升级需复测或请求上游增加显式 opt-out 入口。
  2. T05 仅验证了**单个** 60s 墙钟周期（`level: 0` 基础 `model` 报告）；**未验证**多周期连续触发、更高层级 rollup 汇总报告、宿主重启/冷恢复后的报告补抓行为，也未验证 `no-activity` 路径。
  3. 实时 `plugin:timeline/{request,report,failure}` 计数由探针通过 `ctx.on('session/event')` 采集；早先 T01–T04 中的 `session.events` 扫描在 DSH `0.4.0-rc.1` 上恒为 0（相关判定已由 wire 与 `ctx.timeline.stateOf` / `sessionProjections.stateOf` 交叉支撑）。
  4. `ctx.timeline.edit` / `/timeline` owner RPC 仍可由宿主 owner 侧访问（本探针用它种树与触发优先级变更）；历史会话切换前已写入的 `role: 'system'` 前缀保留在 append-only 日志中（通过后续 `<system-reminder>` 撤回语义失效）。
  5. **关于放行 #276**：是否接受以 `timeline/installation` 作用域声明作为临时隔离机制放行统一切换，需由 lead/需求方确认；若要求零内部事件依赖，则需保留未完成状态并先推动上游提供正式按会话停用 API。

## 产物与验证命令

- 独立文件（仅限 #275 探针、判定、测试与文档，未改业务逻辑）：
  - `scripts/lib/timeline-isolation-eval.mjs`（保留 T01–T04，新增 T05 定时报告判定）
  - `tests/timeline-isolation-probe.test.mjs`（保留原有 3 项，新增 4 项 T05 定向单测，共 7 项）
  - `scripts/hive-timeline-isolation-probe/{package.json,cordis.patch.yml,index.js}`（新增 `session/event` 实时采集与报告投影字段，`probe_hold` 上限调至 90s）
  - `scripts/mock-timeline-isolation-llm.mjs`（新增 `[PROBE_HOLD_TIMER]` 双段保持与 `parseSummary` 兼容结构化报告响应及日志分类）
  - `scripts/run-timeline-isolation-host-check.mjs`（保留 T01–T04，新增并发 68s 真实定时报告阶段 T05 与版本/时间戳采集）
  - `docs/275-timeline-isolation-verification.md`（本报告）
- 证据输出（`.gitignore` 忽略）：
  - 原轮：`docs/evidence/timeline-isolation-host/`
  - 本轮定时报告补测：`docs/evidence/timeline-isolation-host-timer/summary.json`、`docs/evidence/timeline-isolation-host-timer/raw/{mock-requests.jsonl,inspections.json,host.log}`
- 实际运行命令与退出码：
  - `node --check scripts/lib/timeline-isolation-eval.mjs && node --check scripts/hive-timeline-isolation-probe/index.js && node --check scripts/mock-timeline-isolation-llm.mjs && node --check scripts/run-timeline-isolation-host-check.mjs && node --import ./scripts/h217-resolve-hooks.mjs --test tests/timeline-isolation-probe.test.mjs` → 退出码 `0`（7/7 pass）
  - `node scripts/run-timeline-isolation-host-check.mjs --out docs/evidence/timeline-isolation-host-timer` → 退出码 `0`（T01–T05 全部 PASS，`PUBLIC_ONLY_TIMED_REPORT_LEAK: true`，`VERDICT: feasible-with-scoped-installation-claim`；隔离进程已退出，无残留）
