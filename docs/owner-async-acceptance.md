# Hive 异步交办开发验收

> 说明：以下「结果 / 宿主实测」为 PR #289（基线 dev `5b5a25a3`）的历史验收记录，当时标准维护仍标注为 `host-maintenance`（后台办理）。当前契约已去除 `host-maintenance`，新版宿主实测待补跑（本文件不将旧结果冒充新版证据）。

## 当前契约变更（去除 `host-maintenance`）

- 所有异步交办（含 `worktree-ignore`、`account-pin`、`check-status`、`delegate-investigation`、`delegate-maintenance`）均由真实可见的独立原生 DSH 会话执行，`source=delegated-session`。
- 每个通过校验的仓库任务新建独立原生会话；标准维护在绑定工作区执行，只读调查在只读绑定目录执行，轻量维护在独立隔离工作树执行。
- 执行会话通过 `hive_tools({ group: "handoff" })` 加载后主动调用 `hive_owner_task_execute({ taskId })`；仅允许绑定会话执行冻结操作，禁止自行指定目标参数，无会话绝不回退。
- 保留 `[HIVE-OWNER-TASK]`、`[HIVE-OWNER-TASK-RESULT]`、`[HIVE-OWNER-TASK-BATCH]` 原协议，`task.delegate.sessionId` 及回执 `item.sessionId`。
- 界面如实展示历史 `host-maintenance` 旧记录；新任务展示执行会话 ID 并复用现有会话跳转。

## 历史结果（PR #289 / dev `5b5a25a3`）

基线 dev 5b5a25a3。实现位于 Ghost-Hive-init-acceptance 集成工作树，保留此前测试精简。未提交、推送、发布、升级或操作日用工单。

负责人默认只读。交办通过 handoff 工具组提交并按请求查询，当时标准维护由后台办理（`host-maintenance`，已由上述新契约取代），临时会话独立执行，正式工单保留原流程。支持逐项暂停、恢复、撤销和通知补发。工作树初始化不会重派工单。

隔离宿主使用真实 DSH、临时 Git 仓和本地受控模型。主管提交后先结束回合，Git 钩子阻塞期间同仓负责人完成第二请求和查询，放行后仅产生一次目标提交，主管拿到提交号。另验证临时只读调查和独立工作树文档写入。

Chrome 隔离页面实测两仓首次初始化成功并显示提交号，重复操作均已满足。60 仓测试含 20 个已覆盖、20 个新增、15 个已有改动和 5 个排除。

12 个定向测试文件 132 项通过。最后调整手动命令和角色文案后复跑相关 23 项通过，宿主 15/15。两组定向测试有重叠。未运行全部发布套件。账号分支读取使用受控返回，未操作真实账号。重启恢复使用持久记录回放。

轻量写入隔离到指定工作树，路径范围在结果核验时检查，超出范围保留现场并上报。撤销不会自动回滚已发生的写入。正式工单取消归档不在本轮。

## 宿主实测

- PASS H01 隔离 DSH Web Host 以真实插件与 Remote 注册入口启动主管会话
- PASS H02 主管会话由生产 managerChat 创建并登记到该空间
- PASS H03 真实主管职责注入包含默认先咨询、只读核实源码、简单非业务直接处理与正式开发边界
- PASS H04 明确选择 API-Doc 只创建该业务仓的负责人，协调仓与未选 Proto 均未被创建
- PASS H05 咨询请求带原问题与模拟工单到达所选负责人，原请求答复回到主管并绑定同一 consultId
- PASS H06 普通咨询不占正式名额、不创建执行或工作树或接管记录
- PASS H07 同一主管第二次显式选择另一业务仓命中其独立负责人，原请求答复仍回主管
- PASS H08 协调仓无负责人且即使由主管选择也明确拒绝，不创建会话、不写咨询台账或工作记录
- PASS A01 主管受理初始化并结束回合，提交仍未完成
- PASS A02 同仓负责人处理第二请求并完成进度查询，首个提交仍未放行
- PASS A03 仓库仅产生一次目标提交且主管收到对应提交号
- PASS probe-read 临时执行会话独立办理并向负责人回传 delegate-investigation
- PASS probe-write 临时执行会话独立办理并向负责人回传 delegate-maintenance
- PASS H09 没有调用真实 gh 或写外部仓库；仅隔离临时目录与本机回环模型
- PASS H10 已安装 Host 与用户桌面 profile 指纹逐字节不变
- RESULT pass (15/15 checks)
