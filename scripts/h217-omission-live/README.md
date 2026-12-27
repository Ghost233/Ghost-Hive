# Ghost-Hive #198（H217 遗漏交接原生召回）隔离验证入口

验证目标：在受控的两张单仓工单（`fixture-org/repo-a#1`、`fixture-org/repo-a#2`）中，让原执行会话第一回合仅用一句中文说明下一步并正常结束（零工具调用、无新提交、未勾选验收、未登记等待），随后**完全由真实 Hive 监督与容量调度自动触发 `[HIVE-RECALL ...]` 原生召回**，观察原执行者核实现场后完成实际提交或登记真实等待，并确认静默窗口内无重复投递、无跨会话误投。

## 运行模式

1. 离线合成自测（不启动宿主、不调用模型、无网络）：
```bash
node scripts/h217-omission-live/launch.mjs --self-test
```

2. 宿主启动预检（启动真实本机 Station 宿主与隔离夹具，校验绑定、预设、压缩能力与空闲观测，**零模型调用**）：
```bash
"/Applications/Ghost DSH Station.app/Contents/Resources/node" --import ./scripts/h217-resolve-hooks.mjs scripts/h217-omission-live/launch.mjs --check-host
```

3. 正式单次实测（由主线程执行；会调用 `http://127.0.0.1:3425/v1` 本机 Station 模型网关）：
```bash
"/Applications/Ghost DSH Station.app/Contents/Resources/node" --import ./scripts/h217-resolve-hooks.mjs scripts/h217-omission-live/launch.mjs --live
```
可选环境变量：`H217_OMIT_QUIET_MS`（默认 `150000`，单位毫秒，用于调整两单恢复后的静默复核窗口）。

## 隔离与不干预约束

- 每次运行在 `/tmp/hive217-omit-*/trial` 创建全新的临时本地仓、裸仓、模拟 `gh`、`HOME`、`DSH_HOME`、`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`，不读取日用配置或凭据。
- `base.yml` 沿用 `scripts/h217-live/base.yml` 的本机 `magpie-responses` 接线与 `codex/*` 模型 ID，仅将 `supervisorEnabled` 设为 `false`，关闭周期性 LLM 巡检，保留 Hive 内建的确定性遗漏召回扫描（`reconcileHandoffRecall` 在 `settings.enabled === false` 判断之前执行）。
- `probe/index.js` 只做两项写操作：在 `--live` 开始时按顺序向主管会话发送 `#1` 与 `#2` 各一条接管指令；在两单满足 `readyForQuiet` 且静默期无异常后写入 `stop`。**绝不**直接调用召回函数，也不向执行会话代发恢复提示。
- `startAuthorizationStore` 仅允许 `github.com/fixture-org/repo-a` 的 `takeover`、`start`，禁止 `merge`、`publish`、`deploy`、`cleanup`。
- `ctx.tools.guard` 禁止 `web_*`、`remote_*`、`terminal_*`、`mcp__*`、`cua`、`schedule_*`、`archive_*` 与高危 `hive_*` 管理工具以及 `sandbox_permissions` 提权；保留 `hive_register_wait`、`hive_takeover_issue`、`hive_query_issue_progress`。

## 产物与证据位置

运行结束后会在标准输出打印 trial 目录路径（`/tmp/hive217-omit-<rand>/trial`），关键文件如下：

- `fixture-manifest.json`：隔离空间、仓库、主管会话与 `quietWindowMs`。
- `host-checked.json`：`--check-host` 预检通过快照。
- `accepted.json`：两单顺序接管请求 ID 与主管会话 ID。
- `native-events.jsonl`：全部可见会话的原生事件流快照。
- `observed.json` / `capacity.json`：会话运行/队列/空闲摘要与容量快照。
- `evidence.json`：每轮观察计算的两单证据报告（`round1CompletedObserved`、`round1ZeroToolCalls`、`recallRequestedByHive`、`recallTargetsOriginalSession`、`nativeRecallDeliveredOnce`、`recallDeliveryObserved`、`noForeignDelivery`、`noDuplicateRecall`、`recoveredByCommitOrWait`）。
- `final-evidence.json` / `completed.json`：静默窗口结束后的最终判定与空闲确认；若出现重复召回或断言失败会写入 `error.json`。
- `steps.log` / `host.log`：阶段时间线与宿主日志。

## 已知边界

- 本验证入口仅覆盖“遗漏交接 → 原生召回原执行者 → 恢复提交或登记真实等待 → 无重复投递”的实测接线；已有工具回执豁免、人工暂停/待答/外部等待免误催、等待名额与已转交旧执行者抑制由 `evidence.mjs` 合成自测与生产单测覆盖。
- 若执行者在第一回合违反工单首轮约定（提前调用了工具或完成了提交），`round1ZeroToolCalls` / `recallRequestedByHive` 会如实判负并留存证据，不作伪造或放宽。
