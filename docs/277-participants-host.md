# #249 / #277 隔离宿主四会话汇合补验

## 验证对象与候选校验

- 固定产品候选：`6c1241853e78594ebb3eccb93a5759fae3da397e7eaaf992d088504f6446a8fd`
- 本次运行 `HEAD`：`6c1241853e78594ebb3eccb93a5759fae3da397e7eaaf992d088504f6446a8fd`
- 宿主环境：Ghost DSH Station `1.3.0`、DSH / Timeline / Scope `0.4.0-rc.1`、Node `v24.22.3`
- 提交后复跑兼容：`scripts/run-277-participants-host.mjs` 校验 `6c1241853e78594ebb3eccb93a5759fae3da397e7eaaf992d088504f6446a8fd` 为 `HEAD` 祖先，且 `plugin`、`scripts/hive-timeline-isolation-probe`、`scripts/h217-resolve-hooks.mjs` 对该候选零差异、无未跟踪文件；证据同时记录实际 `head` 与固定 `productCandidate`。

## 隔离夹具（零生产代码改动）

- `scripts/run-277-participants-host.mjs`：默认顺序运行两个完全独立的隔离 DSH 宿主场次（也可传 `--mode single` / `--mode control`），使用临时 Git（`dev` 分支、`source: 'local'`、`GIT_ALLOW_PROTOCOL=file`）、本地回环模型桩和带原子文件锁的假 `gh`；每场结束终止全部自启子进程并清理临时目录。
- `scripts/fixtures/277-participants-fake-gh.mjs`：记录每次 `gh` 调用的序号、方法、目标、退出码、评论 ID 与摘要至 `gh-calls.jsonl`；通过 `#!/bin/sh` 包装器避免 Node 路径含空格；对未预期调用返回退出码 `2`。
- `scripts/fixtures/277-participants-host.mjs`：提供 `/create-workspace-session`、`/setup`、`/allow-start`、只读 `/state`、`/board`（真实 `entry.hiveRemote.board()`）、`/lifecycle`、`/turn-counts`（按 `source.kind` 与显式 `h277-user-turn-*` `rpcId` 精确区分人类用户回合、插件投递与 DSH 系统上下文快照）、`/sessions`、`/native-delivery-count`、`/parse-plan`；不伪造执行、席位或回报状态。
- `scripts/fixtures/277-participants-mock-llm.mjs`：本地回环 SSE 模型桩，支持 `MOCK_DEV_MODE=single|control` 与命名 hold gate，记录请求、`timelineTools`、`hasPlanningText`、`toolName` 与 `lastToolResultPreview`。

未访问真机、远端、浏览器或日用 DSH 实例，未改动 `plugin/` 或既有 `#275`/`#276` 脚本。

## 纠偏说明（响应复核）

1. **`capacity-service.js:1444-1456` 预检行为**：`runTick()` 在遇到 `authorization-pending / not-evaluated` 时**会**异步触发 `preflightStartAuthorization()` 并在变化后再次调用 `runTick()`。此前将接管瞬间的 `not-evaluated` 推断为“不会自动评估”是错误的；本次 `single` 场在空队列预置 `active` 后，仅靠单次接管回合即自动触发预检并完成开发者派发（`afterSingleHandoffImmediate` 已观测到 `executionCount: 1`、`occupied: 1`、`previewSkipped: [{ reason: 'dispatching' }]`）。
2. **容量字段名**：使用 `capacityService.settings().effectiveCapacity`（真实读取并断言等于 `4`），不再读取不存在的 `.limit`。
3. **真实看板快照**：新增 `entry.hiveRemote.board()`（`GET /board`），与 `hive_inspect_plan_participation` 工具输出分开记录并逐项断言 `metrics.occupancy`、`rows[0].seat`、`rows[0].participation`。
4. **单次用户交办与原生回合计数**：将“空队列预置 `active` 后仅一次用户交办（`single`）”与“原多回合主管驱动对照（`control`）”拆为两场独立运行，并对主管、开发者及三名参与者统计真实 `user/message` 分布（区分人类用户回合与 DSH `runtime-context`/`skill-catalog`/`time-context` 系统上下文快照）。

## 双场实测结果（全部退出 `0`）

汇总证据：`docs/evidence/277-participants-host.json`（`passed: true`）
分场证据：
- `docs/evidence/277-participants-single-handoff.json`（`passed: true`）
- `docs/evidence/277-participants-control-multi-turn.json`（`passed: true`）

| 指标 | `single`（一次用户交办） | `control`（原多回合对照） |
| --- | --- | --- |
| 空队列预置 `lifecycle=active` | 是（`preSetupMgrHumanTurns = 1`，预置 `queue` 为空） | 否（`0`） |
| 场景内主管人类用户回合数 | **`1`**（仅 `接管 acme/repo#12 并开工`） | `4`（接管、`继续 Hive 调度`、指派、恢复 `p2`） |
| 开发者 / `p1` / `p2` / `p3` 人类回合 | `0 / 0 / 0 / 0`（`dev` 含 `3` 条 DSH 系统上下文快照） | `0 / 0 / 0 / 0`（`dev` 含 `3` 条 DSH 系统上下文快照） |
| 开发者工具序列 | `hive_tools` → `hive_read_issue_plan` → `hive_tools` → `hive_assign_plan_participants` → `hive_manage_plan_participant` | `hive_query_issue_progress` |
| 接管后即时状态 | `executionCount=1, occupied=1, effectiveCapacity=4, dispatching` | `executionCount=0, occupied=0, effectiveCapacity=4, authorization-pending/not-evaluated` |
| 峰值容量 / 独立原生会话数 | `occupied=4, effectiveCapacity=4, distinct=4` | `occupied=4, effectiveCapacity=4, distinct=4` |
| 真实 `hiveRemote.board()` 峰值 | `occupancy={occupied:4, effectiveCapacity:4, source:'capacity'}`, `seat='held'`, `formalTotal=3, activeLive=3, temporaryHelpers=0`, `activeMembers={total:1, active:1, live:true, registered:4}` | 同左（`occupied=4, effectiveCapacity=4, seat='held', formalTotal=3, activeLive=3`） |
| 等待 → 定向恢复执行者 | `developer-same-turn`（`3/4 → 4/4`，复用原 `p2` 会话，`retestSeq=1`） | `manager-followup-turn`（`3/4 → 4/4`，复用原 `p2` 会话，`retestSeq=1`） |
| 恢复后看板 / 投递计数 | `occupied=4, effectiveCapacity=4`；`dev:1, p1:1, p2:2, p3:1` | `occupied=4, effectiveCapacity=4`；`dev:1, p1:1, p2:2, p3:1` |
| 重复指派 / 不变条件恢复 / 重复恢复 | 均未误重派（`p1/p2/p3` 分别维持 `1/1/1`、`p2=1`、`p2=2`） | 同左 |
| 并发回报与唯一计划评论 `#500` | `S1/S1.1/S1.2/S1.3` 全 `completed`，`board.reported=3` | `S1/S1.1/S1.2/S1.3` 全 `completed`，`board.reported=3` |
| 假 `gh` 调用统计 | `total=67, creates=1, patches=4, unexpected=0, uniquePlanComments=1` | `total=64, creates=1, patches=4, unexpected=0, uniquePlanComments=1` |
| 最终结案与席位释放 | `settled`, `releaseCount=1, dupRelease=0`, `occupied=0/4`（看板一致） | `settled`, `releaseCount=1, dupRelease=0`, `occupied=0/4`（看板一致） |
| 托管会话 Timeline 泄露 | `0` | `0` |
| 清理状态 | `tempRemoved=true, ownedProcessesExited=true, pageClientsUsed=0` | `tempRemoved=true, ownedProcessesExited=true, pageClientsUsed=0` |

## 实测边界

1. 3 个空闲原生参与者会话由宿主夹具在交办前经 `ctx.sessionController.create` 创建；当前 Hive 公开工具无新建空白参与者会话工具。
2. `single` 场中，预置的 3 个参与者会话 ID 写在假 `gh` 工单 `#12` 正文作为已交办上下文；开发者在首轮通过真实 `[HIVE-DISPATCH]` 正文与 `hive_read_issue_plan` 读取计划并完成指派与同轮恢复。
3. `hiveRemote.board().metrics.activeMembers` 在四席满载时实测为 `{ total: 1, active: 1, live: true, registered: 4 }`（`total/active` 仅计主执行者，`registered: 4` 与 `rows[0].participation.activeLive: 3` 反映全部 4 席），如实保留于证据 JSON 供产品侧参考。
4. 临时 Git 使用 `source: 'local'`，假 `gh` 与本地模型桩（含 hold gate）未覆盖真实 GitHub 网络、真实模型推理、真机与浏览器 UI。

## 复现命令

```sh
node --check scripts/run-277-participants-host.mjs
node --check scripts/fixtures/277-participants-fake-gh.mjs
node --check scripts/fixtures/277-participants-host.mjs
node --check scripts/fixtures/277-participants-mock-llm.mjs
node ./scripts/run-277-participants-host.mjs
# 也可单独运行：
node ./scripts/run-277-participants-host.mjs --mode single
node ./scripts/run-277-participants-host.mjs --mode control
git diff --check
```
