# Auto 精确授权

这是按需启用的 Ghost Hive 扩展。普通安装保留现有审批行为。仅适配官方 Auto Review 0.4.0-alpha.1，使用前需在同一临时配置内提供官方包和 dsh-ghost-hive。

## 启用与退出

在全新启动的独立 Host 上用 `--patch` 指向同目录的 `auto-review.patch.yml`。它停用独立注册的 `auto-review` 行，由 `dsh-ghost-hive/auto-review` 加载同一官方组件一次。不要热卸载或同时加载两份 Auto。移除启动补丁并重启可恢复默认行为，不会自动删除已保存的规则。补丁要求原有 Auto 行的标识为 `auto-review`，且官方包能从 DSH_PROFILE_DIR 解析。

适配器使用局部 Context 代理包装官方组件注册的预执行监听器，不改 DSH 源码。仅在 Auto 预设下匹配。命中时不向审查模型发送本次调用，后续审批、工具守卫、业务权限和文件沙箱仍然有效。未命中沿用原版。官方版本不匹配或规则文件损坏时使用原版。若依赖缺失或启动时没有 Auto 预设，请停止使用该配置，恢复原始启动方式。

## 设置和撤销

宿主所有者进入「设置 → Ghost Hive 命令与审批统计」。选定会话，默认授权该会话所在工作区。也可限定该会话，或选择本配置内全部工作区。会话迁出原工作区后，原会话级规则失效。无法确认唯一归属和显式远端调用时，不使用规则。

1. 默认每行输入一条完整命令，最多 32 条。要允许指定参数组合，分别列出 `git status` 和 `git status --short`。每条最多 100 个字符，不支持通配符、引用、变量展开、串联、重定向和额外工作目录等执行参数。命令描述不参与匹配。
2. 按工具名授权意味着该工具所有参数均适用，请慎用。Bash 和 run_code 不接受这种授权。需要限制参数时，展开统计分组，点「选择具体调用」，选定完整参数。仅在所有者请求时提取可用样本，每组最多 50 个。统计只用于选择，不会自动授权。
3. 查看预览中的范围和参数，确认添加。已有规则可逐项撤销，撤销后新调用恢复原生审查。已开始执行的操作不会被撤回。

授权规则独立于统计窗口，按配置目录区分，持久化在 DSH 数据目录的 `dsh-ghost-hive/auto-rules` 下，包含所选参数明文。请勿保存敏感内容。仅在信任本地系统账户和该配置中其他插件时使用。不要用多个 Host 同时管理同一配置。

## 隔离复验

在 Ghost Hive 仓库根运行。使用临时工作区、真实 DSH 与回环模型，正常结束自动移除临时宿主。

```sh
out=$(mktemp -d)
node scripts/run-approval/host-check.mjs --rules --out "$out/standard.json"
node scripts/run-approval/host-check.mjs --rules --default-preset ptc --suite hive-ptc --out "$out/ptc.json"
node --test tests/approval/rules.test.mjs
```
