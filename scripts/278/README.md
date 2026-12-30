# Ghost Hive #278 隔离真实宿主连通性预检入口（供 #279 / #280 复用）

本目录提供 `#279`（正式初审）与 `#280`（基于首轮记录的正式增量复审）可复用的隔离真实 DSH 宿主底座、零写入只读 Issue 快照查询、宿主侧受控 Issue 读写回、原生会话/子会话工具轨迹采集与台账审计。

> **重要范围说明**：`run-278-host.mjs` 仅用于 **连通性预检**（`dry-run` / `verify-baseline`），不通过 Hive 正式审查入口，也不模拟初审或复审。已移除易误解的 `initial-review` / `incremental-rereview` 通用观察 prompt 模式；后续 `#279` / `#280` 正式演练应由独立脚本调用 Hive 正式入口并复用本目录 `harness.mjs` 与 `probe/`。

- 不包含产品代码改动，不修改仓库既有脚本或测试。
- 不预设模型答案、不注入预期缺陷。
- 不读取 `~/.dsh` 日用配置或真实凭据，不访问真实 GitHub、真机或浏览器。
- 默认运行（未传 `--run-model`）仅执行 `dry-run`，不会调用真实模型补全接口。

## 组件说明

| 文件 | 说明 |
| --- | --- |
| `scripts/278/readonly-gh.mjs` | 零写入只读 `gh` shim：仅从只读快照文件（`mode 0o444`）响应 `gh issue view` / `gh api --method GET` 查询，不建锁、不写日志、拒绝一切写方法/参数/GraphQL。 |
| `scripts/278/probe/` | 轻量 Host-only 控制探针 `@local/hive-278-probe`：通过随机 token 保护的 loopback HTTP 接口创建隔离会话、核验/锁定 `read-only` 权限、发送原生 prompt、等待 idle，使用 DSH 0.4.0-rc.1 `sessionController.events({ address, maxMessages, beforeSeq })` 分页读取完整事件，报告 `approval/asked`、`request/header` 工具清单与递归子会话轨迹，并如实上报 `adjudicationStoreRegistered`。 |
| `scripts/278/harness.mjs` | 可复用模块：`git archive` 归档已提交插件候选、探测本地无凭据 loopback 模型路由（优先 `127.0.0.1:54841/v1` qwen4，备选 `127.0.0.1:3425/v1` `group/deepseek`）、创建 `file://` 合成仓库与随机标记、分离只读 `roBinDir` 与宿主侧受控写 `rwBinDir`（复用 `scripts/fixtures/277-combined-fake-gh.mjs`）、严格校验工具证据（`verifyToolEvidence`）、评论唯一性审计（`auditIssueCommentsUniqueness`）、台账审计（`auditHiveLedgers`，无空数组兜底）以及脱敏函数复用（`scripts/fixtures/277-review-host.mjs`）。 |
| `scripts/278/run-278-host.mjs` | 连通性预检 CLI：仅支持 `--dry-run` 与 `--mode verify-baseline --run-model`。 |
| `scripts/278/harness.test.mjs` | 离线单元测试（9 项，不启动宿主、不调用真实模型）。 |

## 常用命令

```bash
# 1) 离线单测（不启动宿主、不调用真实模型）
node --test scripts/278/harness.test.mjs

# 2) 安全预检（归档候选、探测 /v1/models、验证只读快照与宿主写读回；不调用模型补全）
node scripts/278/run-278-host.mjs --dry-run --candidate HEAD --out /tmp/ghost-hive-278-dryrun

# 3) 真实模型连通性预检（显式 --run-model 与 --model-url；已接入 scripts/278-isolation/ 本地隔离，无重定向/自动回退）
node scripts/278/run-278-host.mjs --mode verify-baseline --run-model --model-url http://127.0.0.1:<port>/v1 --candidate <commit-sha> --out /tmp/ghost-hive-278-baseline
```

## 权限与读写隔离

- **只读会话零写入隔离**：`startIsolatedHost` 默认 `allowControlledHostGhWrite: false`，仅将 `ro-bin/gh` 与 `HIVE_278_RO_SNAPSHOT_PATH` 传入宿主环境，不把 `rw-bin/gh`、`GH_FIXTURE_STATE_PATH`、`GH_FIXTURE_LOG_PATH` 或 `GH_FIXTURE_LOCK_PATH` 暴露给只读会话。
- **正式写入仅经受控宿主路径**：宿主侧受控写入（`writeAndReadBackIssueComment`）使用独立 `rw-bin/gh`（复用 `277-combined-fake-gh.mjs`）并在写后原子刷新 `0o444` 只读快照。
- **无空数组兜底**：`auditHiveLedgers` 严格读取 `reviews.json`、`adjudications.json`、`work-records.json`，文件缺失/解析失败/字段非数组均返回 `count: null, records: null` 与明确 `error`；`hostStatus.services.adjudicationStoreRegistered` 如实反映运行时是否注册了 `adjudicationStore`。
- **工具证据硬校验**：`verifyToolEvidence` 同时要求 `markerToken` 与 `issueNonce` 均不出现在 prompt 中，且各自匹配到 `isError=false`、无 `sandboxDenied`、无 `EPERM`、退出码为 `0`（或省略）的独立原生工具调用与结果。
- **本地网络隔离与日志卫生**：`startIsolatedHost` 与 `run-278-host.mjs` 已接入 `scripts/278-isolation/`（bootstrap 与运行均走 `buildLocalOnlyEnv`、`verifyLocalOnlyRunner`、`--dump-config` 校验、禁用外网插件/预设及 `danger-full-access` 和 `workspace-write`，并以 `ctx.tools.getAll(scope)` 校验工具面不含 `web_fetch`/`web_search`/`plugin_market`）；宿主原始日志仅写入 `tempDir/host.log` 并随退出清理（除非 `--keep-temp`）。

## 已知限制

- 准备阶段执行 `gh issue view 278` 时遭遇 GitHub GraphQL `TLS handshake timeout`，未直接拉取线上 #278 正文；实现依据派单要求与仓库既有探针/脚本（`scripts/run-review-host-check.mjs`、`scripts/fixtures/277-combined-fake-gh.mjs`、`scripts/fixtures/277-review-host.mjs`）。
- 嵌套 sandbox 环境可能无法运行真实 DSH 宿主；遇限请交回非嵌套根环境执行同一命令。
