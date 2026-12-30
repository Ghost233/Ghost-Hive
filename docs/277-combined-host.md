# #249 / #277 单次交办组合宿主验收

## 验证对象与候选校验

- 固定验收汇合提交（本次运行 `HEAD`）：`48e0ba5b25381a928d2b8b5f470f08e1904ce97a7e51de4c42e0be84abcd1e9d`
- 固定产品候选：`6c1241853e78594ebb3eccb93a5759fae3da397e7eaaf992d088504f6446a8fd`
- 保护路径（`plugin`、`scripts/hive-timeline-isolation-probe`、`scripts/h217-resolve-hooks.mjs`）：相对产品候选 `diffClean: true`、`untrackedClean: true`
- 宿主环境：Ghost DSH Station `1.3.0`、DSH / Timeline / Scope `0.4.0-rc.1`、Node `v24.22.3`
- 证据文件：[./evidence/277-combined-host.json](./evidence/277-combined-host.json)（由运行 `node ./scripts/run-277-combined-host.mjs` 本地生成，受 `.gitignore` 忽略不入库）

## 执行口径

- 复用隔离 DSH 正式插件 `dsh-ghost-hive`、临时 Git 仓库（`acme/repo` 与跨空间只读对照 `acme/repo-b`）、本地受控模型桩与带原子文件锁的可记录假 `gh`。
- 交办前预置（空队列）：全局启动授权（`/hive-start-auth set global full`）、空队列 `hive_lifecycle(resume)`（确认 `active`）、预创建 3 个空闲正式参与者会话（`p1/p2/p3`）、1 个跨空间管理会话（`mgrB`）和 1 个非托管普通会话（`plain`，先做 Timeline 保留对照）。
- **交办阶段主管仅 1 次原生用户输入回合**（`mgrHumanTurnsDuringScenario = 1`）；开发者与 `p1/p2/p3` 的原生人工输入回合均为 `0`。
- 全部状态变更走公开工具入口，未写内部台账伪造结果；**但不等同于模型完全自主贯通九组**，其中仅核心交办/派单/等待/恢复/回报由受控模型桩经原生回合发起，其余验证动作由验收脚本经探针 `/direct-tool-check` 直接调用公开工具完成（具体分工见下节）。

### 工具调用归属（模型回合 vs 脚本直调公开工具）

- **受控模型桩在单次主管输入后自行调用的公开工具**（经原生会话回合 / `runTick` / `[ghost-hive-participation]` 唤醒驱动，受门控同步）：
  - `mgr`（交办前空队列预置）：`hive_tools(lifecycle)` → `hive_lifecycle(resume)`
  - `mgr`（单次交办回合）：`hive_takeover_issue` → `hive_tools(records)` → `hive_sync_issue_plan(create)`（遇注入故障 `create-receipt-lost` + `comments-read-timeout`）→ `hive_read_issue_plan` → `hive_sync_issue_plan(sync)`
  - `dev`（`runTick` 自动派发，零额外人工回合）：`hive_tools(records)` → `hive_read_issue_plan` → `hive_tools(participation)` → `hive_assign_plan_participants` → 同轮 `hive_manage_plan_participant(resume)`
  - `p1` / `p3`：`hive_tools(participation)` → `hive_report_participant_result`
  - `p2`：`hive_tools(participation)` → `hive_manage_plan_participant(wait)` →（被 `dev` 唤醒复测）`hive_report_participant_result`
- **验收脚本直接调用的公开工具**（经探针 `/direct-tool-check`，不经模型推理回合）：
  - 工具组切换：`hive_tools`（`resources` / `participation` / `records` / `assignments` / `coordination` / `delivery` / `recovery`）
  - 重复指派防护对照（Phase 2）：`dev` 直调 `hive_assign_plan_participants`
  - 独占资源申请、排队、原子组查询、跨空间只读脱敏、释放与补位（Phase 3）：`p1`/`p2`/`p3`/`dev`/`mgrB` 直调 `hive_exclusive_resource`
  - 外部进展后读取与冲突/不相交三方合并（Phase 4）：`dev` 直调 `hive_read_issue_plan`、`hive_sync_issue_plan`（外部普通评论与外部更新 `S3` 由脚本写入假 `gh` 状态文件模拟）
  - 独立步骤拆单、重复幂等与纠错替换（Phase 4c / G3）：`dev` 经 `hive_sync_issue_plan` 追加补充步骤 `S4` 后，切至 `assignments` 直调 `hive_executor_split_issue`（两次同参调用），在假 `gh` 写入下游 `#13` 阻塞关系后切至 `coordination` 直调 `hive_replace_split_issue`（由 `scripts/fixtures/277-split-check.mjs` 驱动）
  - 交付就绪检查与必要项补齐（Phase 5）：`mgr` 直调 `hive_read_delivery_readiness`、`hive_sync_issue_plan`（将 `S2` 标为 `completed`）
  - 只读恢复检查（Phase 6）：`mgr` 直调 `hive_recover_from_ticket({ readOnly: true })`

## 各阶段动作计数与关键核验

| 阶段 | `gh` 累计 | 创建评论 | PATCH 评论 | 模型请求 | 关键实测结论 |
| --- | ---: | ---: | ---: | ---: | --- |
| `pre-setup` | 0 | 0 | 0 | 4 | 空队列 `active`；`plain` 普通会话保留 Timeline 工具 |
| `phase1-create-receipt-lost-recovered` | 15 | 1 | 0 | 10 | 注入 `create-receipt-lost`（已落库后返错）+ `comments-read-timeout` → 计划记录为 `unverified`；恢复后经 `hive_read_issue_plan` + `hive_sync_issue_plan(sync)` 回到 `verified`，仅 1 条计划评论 |
| `phase2-four-seats-and-board` | 25 | 1 | 1 | 21 | `runTick` 自动派发 `dev`；`dev` 读计划并指派 `p1/p2/p3`，正式看板 `occupied=4/4`、`seat=held`、`formalTotal=3`、`activeLive=3`、`temporaryHelpers=0`、`transferred=false`；重复指派不二次投递 |
| `phase3-exclusive-resources` | 25 | 1 | 1 | 21 | `p1/p3` 并行取得 `android:fixture-01/02`；`p2` 排 `fixture-01` 进入 `resourceWait` 且**席位自动由 4→3**；原子组 `[fixture-02, ios:fixture-01]` 排队且 `ios:fixture-01` 保持空闲（零部分占用）；跨空间 `mgrB` 查询已脱敏；释放 `fixture-01`（`preserveData:true`）后 `p2` 自动补位 |
| `phase4c-split-replace` | 150 | 3 | 5 | 23 | 独立步骤 `S4` 通过 `hive_executor_split_issue` 拆分同仓子单 `#14/#15`（`addSubIssue` 双向读回核实）；重复同参调用 `duplicateCreates=0`、`duplicateParentComments=0`；下游 `#13` 阻塞于 `#14` 后，经 `hive_replace_split_issue` 创建 `#16` 并严格先 `addBlockedBy(seq=106)` 再 `removeBlockedBy(seq=113)` 重绑，写双向互链评论，旧单 `#14` 关闭为 `CLOSED / NOT_PLANNED`（`countedAsCompleted=false`），父单计划零残留 `#14` 且保留 `#15/#16` 与可执行资格 |
| `phase4-external-merge-and-patch-loss` | 184 | 3 | 8 | 28 | 外部普通评论不破坏计划唯一性且不扩权；外部更新 `S3` 后同步骤冲突保留远端 `in_progress`；不相交三方合并同时保留本地 `S2=blocked(objective)` 与远端 `S3=in_progress`；注入 `patch-receipt-lost`（`seq=161`）后并发回报收束，`S1/S1.1/S1.2/S1.3=completed`，`S4` 维持 `split` 且零残留 `#14`，唯一计划评论仍为 1 |
| `phase5-readiness-gate` | 192 | 3 | 9 | 28 | `S2` 客观阻塞期间：提交/审查/PR/合入就绪，**关单待补(1)（返工计数=0）**，补充项 `S3` 与 `S4` 不入 `待补事项`；补齐 `S2=completed` 后转 `关单就绪` 且 `S2` 从 `待补事项` 清除（最终合入回执在本地夹具中仍未产生，如实保留未就绪） |
| `phase6-recover-readonly` | 200 | 3 | 9 | 28 | 同一宿主调用 `hive_recover_from_ticket({ readOnly: true })` 正常返回（`isError:false`），读回原单目标与上下文 |

### 汇总核对

- 原生用户回合：主管交办前 `1`（空队列恢复），交办期间 `1`；`dev/p1/p2/p3` 均为 `0`。
- 假 `gh` 总调用 `200`、意外调用 `0`、`issue-view` `8`、父单创建评论 `3`（其中 `planCommentCreates=1`、`parentAuditComments=2` 分别为拆单与替换审计评论）、子单互链评论 `2`（`#14` 与 `#16`）、`PATCH` `9`、唯一计划评论 `1`、父单总评论 `4`（含 1 条外部普通评论 + 2 条非计划拆单/替换审计评论）。
- 拆单/替换 GraphQL 与工单动作：`issueCreates=3`（`#14/#15/#16`，重复拆单新增 `0`）、`issueCloses=1`（`#14` 关闭为 `NOT_PLANNED`）、`graphqlCalls=12`（`addSubIssue=3`、`addBlockedBy=1`、`removeBlockedBy=1`）。
- 注入故障：`seq=6` `create-receipt-lost`（`wroteDespiteFailure:true`）、`seq=8` `comments-read-timeout`、`seq=161` `patch-receipt-lost`（`wroteDespiteFailure:true`）。
- 模型桩总请求 `28`、鉴权失败 `0`、托管会话（`dev/p1/p2/p3`）Timeline 泄漏 `0`、普通会话 `plainHasTimeline:true`。
- 开发者模型工具序列：`hive_tools → hive_read_issue_plan → hive_tools → hive_assign_plan_participants → hive_manage_plan_participant`。
- 清理：`tempRemoved:true`、`ownedProcessesExited:true`、`pageClientsUsed:0`。

## #249 九组覆盖矩阵与首个不可跨越条件

| 组别 | 组合实测状态 | 说明 / 首个未贯通条件 |
| --- | --- | --- |
| G1 全新接手 | `partial` | 已在同宿主验证 `hive_recover_from_ticket({ readOnly: true })` 正常读回；原会话归档且清空本地账本后的跨工具全新接手未在本单宿主运行中模拟（现有单测覆盖见 [./277-independent-acceptance.md](./277-independent-acceptance.md)）。 |
| G2 并发与断网 | `combined-host` | 创建回执丢失 + 读回超时恢复、PATCH 回执丢失恢复由模型回合触发；外部普通评论不扩权、同步骤冲突保留远端、不相交三方合并保留双方由脚本模拟外部评论并直调公开工具核验，全部在同一交办与同一工单上贯通。 |
| G3 拆分与替换 | `combined-host` | 同宿主单次交办内，由 `dev` 经 `/direct-tool-check` 直调 `hive_executor_split_issue` 与 `hive_replace_split_issue`（受控 GraphQL 假 `gh`）：完成独立步骤 `S4` 同仓拆单 `#14/#15`、重复调用零重复建单与零重复父评论、旧单 `#14` 关闭 `NOT_PLANNED` 不计完成、下游 `#13` 严格先 `addBlockedBy` 后 `removeBlockedBy` 重绑至 `#16`、双向互链、父单零残留 `#14` 且继续完成 Phase 4–6。注：非模型自主推理发起；负责人升级回合未在此 4 席夹具内触发（旧单为未指派未开工子单）。 |
| G4 分阶段交付 | `combined-host` | `p2` 等待与 `p1/p3` 回报由模型回合触发；必要验收 `S2` 阻塞检查、`S3` 非阻塞核对及补齐 `S2` 后重新判定为 `关单就绪` 由脚本直调公开工具完成。 |
| G5 多会话与现场 | `combined-host` | 1 开发者 + 3 正式参与者同时满载 4/4；`p2` 定向等待释放席位并同轮原会话恢复；并发回报收束为 0/4；临时工作树在运行期保留。 |
| G6 版本变化 | `partial` | `p2` 使用 `observedVersion=v1.0.1` 复测并保留 `p1/p3` 既有证据；真实多提交代码变更差异（如仅改 Web vs 改共享逻辑）需多版本构建测试输入。 |
| G7 资源竞争 | `partial` | 由脚本直调 `hive_exclusive_resource` 验证双设备并行、排队自动释放执行席位（4→3）、原子组零部分占用、跨空间（Space B）只读脱敏、释放（`preserveData:true`）后 `p2` 自动补位；跨空间执行会话排队需第二次空间交办。 |
| G8 审查升级 | `unverified-in-combined-host` | 首个条件：三次正式审查失败 + 仲裁需独立审查/仲裁会话与真实 PR/diff 证据，超出单次交办 4 席验证夹具。 |
| G9 看板与切换 | `combined-host` | 正式看板准确反映 4/4 → 0/4 与 `reported=3`；托管会话零 Timeline 工具泄漏，普通会话仍保留 Timeline。 |

## 实测观察（供产品侧参考）

1. `hive_exclusive_resource` 在 `p2` 排队等待 `android:fixture-01` 时，立即进入 `resourceWait` 并自动释放其执行席位（`occupied: 4 → 3`），优于单纯“不占额外名额”。
2. `hive_sync_issue_plan` 三方合并严格校验 `expectedCommentDigest` 与 `workRecordStore` 的归一化基线摘要（`trusted-baseline-mismatch`），外部模拟夹具需使用 `prepareIssuePlan(...).digest` 而非原始正文 SHA-256。
3. 本轮未调用真机、远端写入、真实外部服务、日用实例、浏览器、模拟器或资金；不构成全仓关单依据。

## 复现命令

```sh
node --check scripts/run-277-combined-host.mjs
node --check scripts/fixtures/277-combined-fake-gh.mjs
node --check scripts/fixtures/277-split-check.mjs
node --check scripts/fixtures/277-combined-host.mjs
node --check scripts/fixtures/277-combined-mock-llm.mjs
node ./scripts/run-277-combined-host.mjs
git diff --check
```
