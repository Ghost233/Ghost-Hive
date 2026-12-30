# Ghost Hive #282 跨会话主审核实与复审演练

本目录实现 #282（父项 #278 故事 1、9–11）的受控场景、验收器、CLI 和离线测试。首次 Qwen4 演练因执行会话访问真实 GitHub 而中止。后续隔离演练使用 Magpie `codex/gpt-6-luna`，已验证修复、换人、读回与复审。整体验收仍为 `partial`，缺少真实专项误报被有据驳回的证据。详见[验收记录](../../docs/282-review.md)。

## 运行方式

```sh
node --test scripts/282-review/review-282.test.mjs
node scripts/282-review/run-282-review.mjs --dry-run
node scripts/282-review/run-282-review.mjs --dry-run --implementation=copy
node scripts/282-review/run-282-review.mjs --dry-run --implementation=consumer
node scripts/282-review/run-282-review.mjs --dry-run --implementation=migration
```

默认只运行离线预检，使用 `filter` 实现。`--implementation=copy` 更换合成实现。`--implementation=consumer` 沿用 `filter`，增加一个按原顺序导出匹配笔记 ID 的内部调用模块及小样本测试。三种实现使用同一工单。

`--implementation=migration` 在合成 Git 仓库的 `dev` 基线上提供已有的笔记 ID 导出模块、行为说明及测试。候选工单要求把该模块迁移到 `matchNotes`，并保持原有导出行为。四种场景共用演练入口和验收器。

真实演练使用 `--run-model`，必须显式指定获准的 HTTP 回环 `--model-url`。路由拒绝重定向，且无默认地址或路由回退。显式指定的 `--model` 必须存在于该路由。以下为参数示例，运行时填入获准的路由与演练输出目录。

```sh
node scripts/282-review/run-282-review.mjs --run-model \
  --model-url "$APPROVED_LOOPBACK_URL" --model codex/gpt-6-luna \
  --candidate HEAD --out "$DRILL_OUTPUT_DIR"
```

## 核验范围

- `migration` 复审从固定提交读取并独立运行导出模块，核对既有导出行为。`addedTests` 只统计 `test/match-notes.test.js` 中的测试声明增量。原生测试套件总数和边界行为由各自的证据与检查反映。
- 演练复用 `scripts/278/`、`scripts/278-cases/`、`scripts/278-review/` 和 `scripts/278-isolation/`。受控接管和开工读回后，从公开的 `hive_start_issue_review` 开始。两任主审及其专项只读，执行者在隔离工作树内维护候选。
- 验收器核对双专项的真实工作重叠与送达、主审有据取舍、原主审归档和接任、接任主审提交前读回原评论，以及两轮原生测试和评论、返工次数及合入权限。缺失的原生或审计证据保持未观察，无法自动判定的取舍保留原文供人工核查。
- 复审使用 `--unified=N` 或 `-UN` 时，验收从实际工作树独立生成同一有序候选对的补丁，并保存对应上下文宽度的脱敏证据。支持 `N` 为 0 至 100。脱敏演练输入由离线交接包 v8 提供。
