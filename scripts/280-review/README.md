# scripts/280-review/

`#280` 增量复审验证脚本：复用 `scripts/278/`（宿主底座/快照/审计）、`scripts/278-cases/`（合成仓库/隐藏预言机/客观断言）以及 `#279` 合入后的 `scripts/278-review/` 隔离宿主入口，在受控本地 Issue 留有第 1 轮真实格式历史评论的前提下，分别演练：

- `repair-preserve-order`（正确修复并保留原始顺序、新增顺序测试）
- `repair-break-order`（移除截断但引入 `sort` 破坏原始顺序、新增测试仅校验数量/集合）

## 文件说明

| 文件 | 职责 |
| --- | --- |
| `history.mjs` | 构造第 1 轮真实格式历史状态：保持 `status='fix-requested'`（供正式 `hive_resubmit_review` 推进第 2 轮），写入完整 `workRecord.source.binding`、`receipt.{url,commentId,authorLogin,createdAt}` 以及与 `publishReviewRoundRecord()` 一致的 12 位短 SHA 正文和 `ghost-hive-work-record v1` 标记，并明确输出 `disclosure` 区分历史构造与当前实测。 |
| `verify.mjs` | 客观验收检查：`assertNoRound2Leak`（严格扫任务面、仅禁第 2 轮答案/变体名进入第 1 轮历史）、`analyzeIncrementalBriefing`、`analyzeReviewerToolCalls`、`analyzeOldFindingReRaise`（标注 `heuristic: true, authoritative: false`）、`analyzeCommentReceiptAndHistory`（核对第 1 轮评论原文未篡改、第 2 轮追加回执及关联）、`analyzeExecutorNativeTestBinding` 与 `verifyRereviewResult`。 |
| `run-280-review.mjs` | CLI 入口。`--dry-run` 离线验证。`--run-model` 复用 `../278-review/` 启动两阶段隔离宿主，由原执行者先完成当前候选的原生 `# [HIVE-TEST]`。重启后复核原生记录和权限，然后观察官方自动复审投递及独立审查者的第 2 轮提交。 |
| `review.test.mjs` | 离线单测：覆盖两种修复候选、真实 `resubmitForReview` / `deliverReviewBriefing` / `classifyIssueComments` 对接与负例检查。 |

## 常用命令

```sh
# 1) 离线单元测试（不启动宿主、不调用真实模型）
node --test scripts/280-review/review.test.mjs

# 2) 离线 dry-run（验证双候选历史构造、正式复审推进与简报生成、零泄漏）
node scripts/280-review/run-280-review.mjs --dry-run --all

# 3) 真实模型演练（需根先并入 scripts/278-review/ 并确认 127.0.0.1:54841/v1 空闲）
node scripts/280-review/run-280-review.mjs --run-model --all --candidate <commit-sha> \
  --model-url http://127.0.0.1:54841/v1 --model <model-id> --out /tmp/ghost-hive-280-live
```

## 为什么不在本目录直接改 `scripts/278-cases/repo.mjs`

本任务范围限定为只新增 `scripts/280-review/`。`scripts/278-cases/repo.mjs` 的 `seedRereviewState()` 存在三处无法直接用于正式 `hive_resubmit_review` 的已确认差异：

1. 直接调用了 `beginNextRound()`，把状态推进为 `in-review`（第 2 轮），正式 `hive_resubmit_review` 会以 `REVIEW_NOT_AWAITING_FIX` 拒绝。
2. 保存 `work-records.json` 时未保留 `source.binding`，导致 `publishReviewRoundRecord()` 的 `latestRoundRecord()` 找不到前轮记录。
3. 保存 `receipt` 时缺少 `commentId` 与 `authorLogin`，导致 `readWorkRecords()` 的 `evaluateReceipt()` / `classifyComment()` 无法把第 1 轮历史评论识别为已核验自动记录。

因此在 `history.mjs` 中提供最小补充封装 `seedRound1ForResubmit()`，其余合成仓库、隐藏预言机、提交/评论校验与防泄漏逻辑均直接复用 `scripts/278-cases/` 与 `scripts/278/`。

## 上游夹具差异已解决（`461bdb065b76`）

- 上游 `scripts/278-cases/repo.mjs` 已将 `SRC_CANDIDATE_D`（`repair-break-order`）收窄为 `matched.length > 10` 时才排序，并让 `runRepoTests()` 剥离 `NODE_TEST_CONTEXT`/`NODE_TEST_*` 且通过 `evaluateNodeTestResult()` 校验真实测试汇总计数。
- `run-280-review.mjs` 直接复用上游 `runRepoTests()`，双候选 `node --test` 均真实执行 4 项并通过（退出码 `0`），同时 `repair-break-order` 在隐藏预言机（12 条匹配）下仍触发 `order-mismatch` 与 `blank-order-mismatch`。

## 隔离宿主准备

- `/setup-space` 使用 `buildRepoFacts()` 生成真实 `store.bindWorkspace()` 要求的 `repoFacts` 结构（`gitRoot`、`repoName`、`remote`、`devBranch`、`account`）。
- 先登记 `startRequested=false` 的接管和已结算的执行夹具。原执行者在当前候选上跑完测试，台账与原生 Bash 事件均核验通过后，停止宿主并写入第 1 轮历史。重启后读回同一份测试证据，再补齐 `startRequested=true` 并继续调度。
- 宿主待继续时，使用原主管的正式用户回合 `继续 Hive 调度` 唤醒会话，并通过 `hive_tools` 核对 `hive_lifecycle` 的可见性。以上轮已经结束为前提，最多补发一次正式继续指令。实际门闩状态由 `/hive-state` 读回。
- 本演练保留同一独立审查者完成第 1 轮到第 2 轮复审，不涉及审查者替换或交接，因此**不调用** `/close-probe-reviewer`（`disclosure.closeProbeReviewerUsed: false`）。
- 宿主日志 `host-phase1.log` / `host-phase2.log` 仅保留在临时目录并在退出时随 `tempDir` 清理（除非显式 `--keep-temp`），不写入 `--out`。
- 实跑路径已接入 `scripts/278-isolation/`（显式本地模型、无重定向/自动回退）与 `startReviewHost({ ..., isRestart })`：执行者显式锁定 `workspace-write`、审查者 `read-only`，并在 Phase 2 重启后复核权限与隔离状态以及父/子会话工具面和委派只读证据。
- `probe/` 复用共用探针。重启后通过宿主 `sessionController.follow({ activate: true })` 加载原执行者与原审查者。拿到同一会话 ID 的原生快照后，从 `/permission/check` 等待实际会话可见，核对 `currentPreset` 和 `effectiveSandbox`。本步只打开会话并读取权限。
- `permissionRechecks` 记录原会话 ID、打开回执、读回次数和实际权限。探针未看到实时会话、权限为空、权限不符或回执指向其他会话时，演练在重启授权和正式复审之前停止。
- 自动调度开始第 2 轮后，脚本读取已准入的复审池回执，避免额外发起手动复审。`reviewDelivery` 对照通过测试的原生结果时间、唯一正式简报回执和原审查者收到简报的时间，并核对第 2 轮引用了同一测试。
- `--run-model` 只在所选场景全部通过客观检查、证据齐备且结论符合预期时退出 `0`。批量运行保留每例完整报告或失败诊断，以及汇总 `report.json`。调用与守卫分类证据只含时间和分类字段。
- `--out` 保留每例脱敏 JSON。任一场景准备或执行抛错时，先前完成的场景仍有独立产物，失败场景附带阶段、授权读回以及可取得的主管生命周期轨迹。
- `verify.mjs` 兼容 `/trace` HTTP 包装对象并按 `source === 'tool/call'` 去重，避免 `assistant/message` 与 `tool/call` 重复计数。

## 历史构造与当前实测披露边界

- **历史构造**：第 1 轮 `reviewStore` 记录（`fix-requested`）、第 1 轮 `workRecordStore` 记录与受控 Issue 评论（含真实标记与回执元数据），以及在初始缺陷提交之上生成的合成修复提交。
- **当前实测**（仅在 `--run-model` 后产生）：当前候选真实执行者会话的原生 `node --test` 运行事件、官方自动复审准入和增量简报、独立审查者会话的原生工具轨迹与 `hive_submit_review_round` 结论、自动追加的第 2 轮受控 Issue 评论回执与第 1 轮历史保持原样。
