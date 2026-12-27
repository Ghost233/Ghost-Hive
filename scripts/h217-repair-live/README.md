# 受控专项：A → B → A 同会话返修归位（#224 / #184）

独立验证入口，复用已有 `scripts/h217-live/` 原生宿主框架与 `scripts/h217-multi-repo-fixture.mjs` 合成夹具，不发动三仓长测、不修改生产文件。

## 范围与设计

- **严格两单单仓**：仅绑定 `fixture-org/coord` 与 `fixture-org/repo-a`，移除 `repo-b#3` 且不绑定 `repo-b`。
- **单槽位互斥**：`capacity: 1` 且 `defaultCapacity = 1`，A（`repo-a#1`）与 B（`repo-a#2`）声明同一互斥资源 `text-maintainer`，保证同一时刻只开发一张工单。
- **正式建树 + 本地候选种子导入（避免 `WORKTREE_PATH_EXISTS`）**：
  - 不再在仓库内预建未登记的 `.worktree/issue-1` 或 `issue/1-task-a-normalize-whitespace` 分支；`--live` 由 Hive 正式创建并登记工作树与分支。
  - 初始候选文件存放在仓库外的 `candidate-seed/repo-a-1/`（含 `seed-manifest.json` SHA-256 校验）：`normalize.mjs` 仅检查前一字符而非连续反斜杠奇偶性，基线 `normalize.test.mjs` 通过但未覆盖偶数反斜杠（如 `a\\"  b  `）。
  - Task A 工单说明在 Hive 正式建好工作树后，首轮原样导入该种子目录的 `normalize.mjs` 与 `normalize.test.mjs` 并提交运行测试；不指定模型失败或审查结论。
- **不伪造、不代判、不要求故意失败**：
  - 预检不调用模型、不发交办。
  - 实测模式只发一次初始交办，后续由真实独立审查自主判定、Hive 生产 `reviewAutoFix` 自动送修、`prepareDispatchReuse`/`prepareRepairReuse` 决定复用或回退；探针只读采样。
  - `unsafe-switch` 回退会被单独报告，绝不冒充同会话 `repair-switch` 成功。
- **自然结果透明提示**：因不要求执行者故意失败，实测时 A 的首轮执行者可能主动发现并修掉缺陷，导致首轮审查直接通过（核验器如实输出 `round1-passed-without-repair`）。

## 命令

### 1. 离线合成自测（无 Host、无联网、无模型）

```sh
node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-repair-live/self-test.mjs
```

### 2. 宿主只预检（无模型调用、无交办、最长 90s）

```sh
node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-repair-live/launch.mjs --check-host
```

首行输出独立试验目录 `$trial`（`/tmp/hive217-repair-live-*/trial`）。预检先确认仓库无未登记工作树/分支且 `candidate-seed/repo-a-1` 校验通过，然后先暂停容量（`capacityPausedForPreflight: true`，确保 `intakeStore.takeOver` 钩子不触发派单或模型调用），再通过生产 `intakeStore.takeOver` 与 `prepareIssueWorktree` 真正走完一次「正式创建登记 → 复制并校验种子 SHA-256 后提交 → 再次调用 `prepareIssueWorktree` 走正式复用路径 → `inspectWorktree` 核实 `HEAD` → `observe` 确认仅空闲主管会话」，结果写入 `host-checked.json`（`formalWorktreePreflight` 与 `capacity.settings.defaultCapacity === 1`），不调用模型、不写入 `handoff.lock`。

### 3. 正式单次实测（需本机 `127.0.0.1:3425/v1` 提供 Astra/Sol/Luna）

```sh
node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-repair-live/launch.mjs --live
```

观察完成后在试验目录创建停止标记：

```sh
touch "$trial/stop"
```

探针双采样确认全会话静止且无监督挂起后通过专用管道通知启动器停机（期限 30 分钟，超时返回 `124`）。

### 4. 离线证据核验（只读、不改写试验目录）

```sh
node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-repair-live/evidence.mjs "$trial"
```

返回 `0` 仅当全部必需项通过且 `outcome === "same-session-aba-verified"`。

## 证据位置（均在 `$trial/` 下）

- `fixture-manifest.json`：空间、两单、`candidate-seed/repo-a-1` 路径/SHA-256 摘要、复现表达式与基线检查结果。
- `candidate-seed/repo-a-1/`：只读本地候选种子（`normalize.mjs`、`normalize.test.mjs`、`seed-manifest.json`）。
- `host-checked.json`：预检结果（单槽位、工作树与宿主注册表检查）。
- `accepted.json` / `handoff.lock`：唯一一次初始交办回执。
- `repair-progress.json`：只读台账进度快照（席位、`lastReuse`、`lastReuseFallback`、审查轮次与 `autoFix`）。
- `review-starts.json`：独立审查首轮启动时主管空闲采样。
- `observed.json` / `capacity.json` / `native-events.jsonl`：原生会话与事件流。
- `state/*.json`：持久化台账（`executions.json`、`reviews.json`、`intakes.json`、`spaces.json` 等）。
- `gh-store.json` / `gh-audit.jsonl` / `git-audit.jsonl` / `host.log` / `steps.log`。
