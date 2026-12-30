# #277 宿主验收脚本更新与 G8 失败归属说明

- Timeline：`tree=tree-1166c7f66a853b46` · `tasks=hostadmission` · `task-197`
- 新固定产品：`7efd6ef683ca4786258fc8ecfd4a4feb24ae0f8ad662834b17237116f46f043a`
- 历史文档（`docs/277-joined-host-review.md`、`docs/277-review-host.md`）保持原状，本文件仅记录本轮脚本更新与定向验证。

## 1. 改动范围

- 更新固定产品哈希到 `7efd6ef683ca4786258fc8ecfd4a4feb24ae0f8ad662834b17237116f46f043a`（保持原有祖先、受保护目录差异、未跟踪文件与交接入口 274 文件校验强度及全部相对引用）：
  - `scripts/run-249-acceptance-host.mjs`
  - `scripts/run-277-participants-host.mjs`
  - `scripts/run-277-combined-host.mjs`
- 失败归属、输出隔离与脱敏白名单：
  - `scripts/fixtures/277-review-host.mjs`：
    - 导出 `classifyStartReviewOutcome`，在暴露错误码时严格核对 `REVIEWER_NOT_INDEPENDENT`（记录 `observedErrorCode`、`expectedErrorCode`、`codeSource`；因宿主 `dsh-tools` 仅对 `HarnessError` 附带 `info.code`，未暴露时不伪造已观测错误码），并按 `plugin/dsh-ghost-hive/lib/review/independence.js` 精确核对本人拒绝（`审查者 <id> 是(现任开发者|历任开发者) <id>，不能独立审查。`）与同源/fork 血缘拒绝（`审查者 <forkId> 位于(现任开发者|历任开发者) <id> 的血缘中（临时子代理或同一会话链），不能独立审查。`）正式文案；`queued`、`output-schema-error`、错误码不符或工作区不符等 `tool-error` 一律不得视为拒绝。匹配使用完整错误文本，落盘 `detail` 截断至 300 字符。
    - 新增白名单摘要函数 `summarizeDevSeedBashResults`、`summarizeReviewState` 与共享写盘函数 `writeReviewFailureFile`，移除失败快照中的原始 `preview` 与无关台账正文；仅在确实观测到 `SANDBOX_UNAVAILABLE` 时标记 `NESTED_SANDBOX_UNAVAILABLE`，否则标记 `DEV_CANDIDATE_C1_NOT_CREATED`。
    - `runReviewAdjudicationChecks` 全程维护 `currentStage` 与 `try/catch` 兜底，任意早停（包括自审、fork 血缘断言失败）均覆盖写入带本次 `runId`、`startedAt`、`generatedAt`、`head`、`productCandidate` 与实际 `firstBlocker` 的 `277-review-host-failure.json` 并回调通知外层。
    - `sanitizeText` 补充独立 `token=<val>` 脱敏规则。
  - `scripts/run-277-combined-host.mjs`：
    - 每次运行生成 `runId` 与 `startedAt`。`--review` 模式启动时清理自身历史输出（`277-combined-with-review.json`、`277-combined-failure.json`、`277-review-host-evidence.json`、`277-review-host-failure.json`）；默认六阶段模式仅清理 `277-combined-default-failure.json`，与显式审查输出严格分离。
    - 产品校验失败或阶段 1–6 早停时，`--review` 同步写入带 `runId`、`startedAt`、`generatedAt`、尽力获取的 `head`、`productCandidate` 和实际首个阻断的 `277-review-host-failure.json`；`277-combined-with-review.json` 中通过 `phase7Entered` 如实标记 `executed`。
- 定向测试与清理：
  - `scripts/fixtures/277-review-sanitize.test.mjs`：补充 `classifyStartReviewOutcome` 正式文案/错误码/`queued` 拒绝测试、白名单摘要与 `writeReviewFailureFile` 脱敏覆写测试，以及模拟自审返回 `queued` 时覆盖旧 `NESTED_SANDBOX_UNAVAILABLE` 失败文件的测试。
  - `tests/review/review-admission-independence.test.mjs`：仅删除未使用的 `let ghCalls = 0` 单行，未改动任何产品代码或既有断言。

## 2. 本地验证结果

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `node --check scripts/run-249-acceptance-host.mjs && node --check scripts/run-277-participants-host.mjs && node --check scripts/run-277-combined-host.mjs && node --check scripts/fixtures/277-review-host.mjs && node --check scripts/fixtures/277-review-sanitize.test.mjs && node --check tests/review/review-admission-independence.test.mjs` | `0` | 全部通过（`SYNTAX_OK`）。 |
| `node --import ./scripts/h217-resolve-hooks.mjs --test tests/review/review-admission-independence.test.mjs`（随同轮语法与回归执行） | `0` | 5/5 通过（该轮唯一失败为下文已修复的 `sanitizeText` 独立 `token=` 用例）。 |
| `node --check scripts/fixtures/277-review-host.mjs && node --import ./scripts/h217-resolve-hooks.mjs --test scripts/fixtures/277-review-sanitize.test.mjs` | `0` | 5/5 通过（含修复独立 `token=` 脱敏规则后复跑）。 |

## 3. 交付边界与下一步

- 本轮未在嵌套环境中重复执行真实长宿主测试；未改动 `plugin/`、`scripts/hive-timeline-isolation-probe/`、`scripts/h217-resolve-hooks.mjs`、沙箱配置或任何既有业务断言。
- 待根在非嵌套宿主环境执行 `node ./scripts/run-277-combined-host.mjs`、`node ./scripts/run-277-combined-host.mjs --review`、`node ./scripts/run-277-participants-host.mjs` 与 `node ./scripts/run-249-acceptance-host.mjs` 完成最终验收。
