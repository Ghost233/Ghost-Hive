# 原生审批与精确白名单复现（#109）

下面保留未启用适配器的原始基线。新开发的[可选精确授权扩展](../../plugin/dsh-ghost-hive/docs/auto-review.md)单独使用 `--rules` 复验，包含会话、工作区、全局以及撤销和原生守卫对照。

**精确白名单命中未通过。** 本次在 DSH 0.4.0-alpha.1 的两个临时 Host 中运行。安装版 Auto Review 的 `lib/index.js` 在 `tools/pre-execute` 路径逐次调用 `classifyRisk`，没有按工具名与完整参数配置允许规则的入口。原生工具注册表的名称过滤不能代替审批。

普通会话和 Hive 执行会话各自运行原生工具与 `run_code` 内部调用。四种入口的结果一致。

| 场景 | 辅助模型审查次数 | 夹具实际执行次数 | 原生审批 |
|---|---:|---:|---|
| 允许 | 1 | 1 | 无需人工确认 |
| 相同调用连续两次 | 2 | 2 | 无需人工确认 |
| 拒绝 | 1 | 0 | 请求一次，回答拒绝 |

相同参数重复调用只验证未配置白名单时的默认行为。要通过 #109，需在支持该接口的宿主配置一条精确规则，另行观察命中时不重复审查、参数变化时重新审查、明确拒绝时零执行。#110、#111、#113 仍依赖这一能力。

## 复现

在仓库根目录执行。脚本默认使用本机 Ghost DSH Station 的 Node 和 CLI，临时配置仅连接回环模型。真实 Host 执行审批，模型替身按场景返回固定决定，人工应答探针只能拒绝。脚本不改安装目录或日用配置。

```sh
node scripts/run-approval/host-check.mjs --surface ordinary --mode native-repeat --out /tmp/hive109-repeat.json
```

以下命令会重新生成两份报告，分别覆盖九个默认场景和三个 Hive 嵌套场景。最后一行检查模型决定、执行次数、审批事件与报告隐私。

```sh
node scripts/run-approval/host-check.mjs --out docs/approval/verification.json
node scripts/run-approval/host-check.mjs --default-preset ptc --suite hive-ptc --out docs/approval/verification-hive-ptc.json
node --test tests/approval/evidence.test.mjs
```

退出码 0 表示基线验证成功。真实白名单结论单列在 `acceptance.exactWhitelistHit`，本次为 `not-passed`。
