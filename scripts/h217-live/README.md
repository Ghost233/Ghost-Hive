# 本地三仓原生交办实测

在集成工作树根目录使用 Node 24 与本机 DSH Station。先做宿主检查。

```sh
node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-live/launch.mjs --check-host
```

此模式为每次运行准备全新的临时配置、三个合成仓库、模拟 gh、本地裸仓和空的主管会话。验证三仓绑定、主管权限、原生压缩接口以及容量预览，保存 `host-checked.json` 后退出，不发送交办。压缩是否真正完成需另查原生事件。

运行真实模型需要本机 `127.0.0.1:3425/v1` 提供 Astra、Sol 和 Luna，会产生真实模型用量。

```sh
node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-live/launch.mjs --live
```

标准输出首行是独立试验目录。只发一次初始交办，后续采集会话、原生事件和队列快照，不重发或代替 Hive 做决策。达到 20 分钟或在本轮目录创建 `stop` 文件时停止宿主。日志可能包含临时登录信息，保留在本机，不对外共享。

`accepted.json` 只证明宿主接受了初始交办。`observed.json` 和 `capacity.json` 是最后一次观测快照。核验时应同时读取 `fixture-manifest.json` 指向的原生事件、业务台账和裸仓。退出码不代表业务通过。未经本轮真实证据支持的条件一律未验收，不从其他试验补齐。

分支初始化只为业务裸仓预置从种子提交起步的空迭代分支。合成服务自带的示例失败检查不证明本轮候选经历 CI 失败或恢复。

按原始台账重算可追溯证据，无需连接模型。

```sh
node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-live/evidence.mjs "$trial"
```

`$trial` 为首行输出的试验目录。标准输出包含当前证据和严格核验结果。返回 1 表示仍有条件未满足。脚本不写回试验目录，不会将先前报告中的结论当作新证据。仅从当前台账可还原候选测试、首审、补位、联验记录与模型归属，其他场景仍需独立的原始凭据。

实测模式的 `ci/source` 在裸仓精确提交上运行 `git diff --check` 和 `node --check`，不会执行候选代码。C 还检查 A 的实际 PR 候选是否提供可解析的 `normalize.mjs`。依赖不可用时检查失败，后续查询会复查。结果按提交和检查次数保存，不能代替原执行者的单元测试和跨仓联验。
