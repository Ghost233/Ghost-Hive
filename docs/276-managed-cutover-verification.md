# #276 正式执行切换验证

验收基线为 `3b0dc8fe16bdb10bc89ce10d3c9f169e74207680686ede47887e1a722745451f`，验证对象为该基线叠加本工单工作树的正式插件。隔离宿主使用 Ghost DSH Station `1.3.0`、DSH / Timeline / Scope `0.4.0-rc.1` 和 Node `24.22.3`。

## 同宿主验收范围

脚本从当前工作树加载正式插件，通过原生 `sessionController.prompt` 触发模型调用公开工具。假 `gh` 仅读取两个合成工单，模型监听回环地址，Git 只允许 `file` 协议。宿主、模型、配置和业务状态使用临时目录。#275 的探针用于观察工具调用、Timeline 事件与历史投影。隔离由正式插件注册。

- 旧单 `#12` 先经 `hive_takeover_issue` 登记。随后通过同一个工具要求开工，新单 `#13` 首次登记并开工。对照旧单的登记 ID，核对默认授权时没有投递。
- 通过 `/hive-start-auth set global full` 设置临时宿主开工策略，再由已登记主管的原生用户回合执行 `hive_lifecycle action=resume`。对照两张单的 `formal-dispatch` 事件、原生回执、会话消息和本地模型请求。
- 同一个历史会话从普通会话成为主管前保留实际树和任务。对照切换前后服务和会话投影，核对首次及后续请求的工具、规划通知、状态、进度提醒和优先级通知。
- 普通会话和托管会话同处一个宿主，分别保持运行至少一个 60 秒报告周期。通过 Timeline 事件及模型请求核对普通会话的正向报告和托管会话报告抑制。

## 复现

```sh
node --check ./scripts/run-managed-cutover-host-check.mjs
node ./scripts/run-managed-cutover-host-check.mjs
node --import ./scripts/h217-resolve-hooks.mjs --test ./tests/managed-timeline.test.mjs ./tests/join-260-262-cross.test.mjs ./tests/standalone/recovery-scene.test.mjs ./tests/lifecycle-gate.test.mjs ./tests/recovery.test.mjs ./tests/participation/participation.test.mjs ./tests/participation/participation-plugin.test.mjs ./tests/participation/participation-recovery.test.mjs ./tests/messages/formal-dispatch-channel.test.mjs ./tests/capacity.test.mjs ./tests/capacity/apply-capacity.test.mjs ./tests/execution.test.mjs
git diff --check
```

脚本在 `docs/evidence/276-managed-cutover.json` 保存脱敏结果。结果含基线、版本、老单登记身份对照、投递及模型请求次数、首次工具列表、定时报告事件与请求次数和进程清理状态。脚本对任一验收断言失败返回非零。

## 结果

- 同宿主验收退出 `0`。旧单登记 ID 保留，三次公开接管调用成功。两张单均生成 `formal-dispatch:…:start:1`，各有一条 `observed` 回执、一个原生消息和一个真实执行模型请求。报告观测结束后复点共两条投递。
- 历史树及其中的一条任务在服务和会话投影中均可读。普通会话实际看到五个 Timeline 工具、规划提示、状态、进度检查点和优先级通知。主管切换后的首轮与后续请求没有 Timeline 工具，历史规划指令收到撤回通知。两张单的执行首轮均没有 Timeline 工具及规划、状态、维护提示。
- `69.090` 秒观测窗口内，普通会话有一个 Timeline 报告事件及一个报告模型请求，托管会话两项均为零。隔离宿主和模型进程均已退出，临时目录已回收，浏览器连接数为零。
- 十二个定向测试文件共通过 `164` 项，退出 `0`，包括首次参与者请求与投递回执之间的隔离、临时助手对照和恢复投递。语法检查及 `git diff --check` 均退出 `0`。

## 边界与升级风险

- 本次两张合成工单采用正式无工作树验证入口，验收到执行模型收到投递。显式恢复、受管自动恢复和未知回执的拒绝重投由定向测试覆盖。
- 每会话隔离依赖 DSH Timeline 的内部 `timeline/installation` 归属事件、`agent/inbox/claimed` 与请求组装的先后关系，以及工具变更对 Timeline 内置掩码的刷新。升级宿主时复跑同宿主正向对照，核对首次请求和跨报告周期结果。
- 历史数据继续依赖 DSH 原生事件及投影读取。已有工单沿用工单登记与原生回执，无需旧 Timeline 台账、批量迁移或删除历史。
