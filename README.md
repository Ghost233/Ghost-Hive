# Ghost-Hive

当前版本：`0.1.0`。[发布流程](.agents/skills/deploy-release/SKILL.md) · [验收摘要](docs/VERIFICATION.md)

**dsh-ghost-hive** 是独立的 DSH Host 插件。它支持单仓和多仓协作空间、工单接管与派发、在途范围调整、独立审查、迭代交付与回执核对。用户可以在 Web 项目空间页设置仓库负责人、角色模型和执行容量。

## 工作区兼容

同一插件支持 DSH `0.3.0-rc.5` 和 `0.4.0-alpha.1`。Alpha 1 的工作区可以包含多个目录，当前绑定只取主目录对应的 Git 仓库。多仓协作模式下，每仓绑定一个独立工作区。详见[工作区与仓库绑定](docs/WORKSPACE-REPOSITORIES.md)。

## 插件入口

支持按会话加载工具的宿主中，普通会话默认显示空间列表和 `hive_tools`。主管、负责人、执行者各显示 6 项，审查者 5 项，仲裁者 4 项。进度和生命周期在 `status` 组。调用 `hive_tools({ group: "manager" })` 后，下一步可见接管、规划和咨询工具。切换组会替换之前的可选组，`default` 恢复默认。原有权限检查不变。

标准 gh 凭据助手支持按仓库或组织指定账号。多账号无法唯一核对时会停止并提示原因。执行 PR 的 Git 推送仍需独立 `GH_CONFIG_DIR`，API 令牌不会传给 Git 钩子。

### 按仓库固定 GitHub 账号

在「项目空间」关联工作区时，可勾选「固定 GitHub 账号」。选择已有的独立账号目录，核对本仓库提交姓名和邮箱后点击「绑定并固定账号」。已有仓库可展开后点击「核对 GitHub 账号」补配。普通绑定仍可单独使用。

在绑定的主管或负责人会话运行 `/hive-init`。主管默认处理当前空间全部业务仓，排除协调仓。负责人只处理本仓，单仓空间处理本仓。也可指定 `/hive-init owner/repo` 或 `/hive-init 空间名 全部业务仓`。

- 默认检查绑定和开发分支，缺少 `/.worktree/` 时只为该规则单独提交根 `.gitignore`，不推送、不自动改账号。
- `/hive-init 检查` 只读核验。工作树规则、账号固定和非交互 Git 远端分支读取全部通过才显示已就绪。远端读取使用 `git ls-remote`，不下载对象。
- 缺少账号时，核对候选身份后可一次确认多仓配置。单仓示例为 `/hive-init acme/service 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com`。如整个空间使用同一身份，将示例仓库替换为 `空间名 全部业务仓`。请替换示例身份，勿提供凭据。

已授权开工的工单如果在创建执行会话前因 `FETCH_FAILED` 停下，之后同仓、同开发分支的初始化或账号固定核验通过时，Hive 会重新检查原单。恢复调度时也会核对已有回执。只有原授权、负责人收件、依赖和名额等条件都满足时才会重试。只读检查不触发重试。再次拉取失败后，旧回执不能重复使用。

同一用户消息重试相同初始化请求会复用批次，新消息可重新核验。批次汇总包含全部匹配任务，明细优先展示异常，旧记录缺少证据时标为未核实。

固定前核对 GitHub.com HTTPS 远端、实际登录与仓库读取权限。Hive 复用 Station 随包的 `configure-gh-account` 脚本，写本地 Git 身份、HTTPS 助手、`.ghswitch` 及项目根 `.gitignore` 的 `/.ghswitch` 规则，不自动提交。缺少独立账号目录或声明冲突时，请先在对应仓库使用 `/configure-gh-account`。读取成功不表示具有推送权限。若写入后回读失败，先重新检查本地状态。


- `hive_create_space({ name, multiRepoMode? })`：创建单仓空间（默认）或显式多仓协作空间；不扫描目录、不自动绑定工作区。
- `hive_enable_multi_repo({ spaceId, workspaceId | workspacePath?, devBranch? })`：指定协调工作区并启用多仓协作模式；已绑定单仓的空间可直接将原仓升级为协调仓，保留原任务和会话历史，解除原业务负责人及开发分支绑定。
- `hive_bind_workspace({ spaceId, workspaceId | workspacePath, devBranch })`：按已存在工作区 ID 或已登记的精确路径手动绑定；单仓空间仅允许一仓，多仓协作空间在指定协调仓后可追加多个目录外的业务仓。读取 `origin` 远端，经现有只读认证入口核对 GitHub 账号，校验并保留已有本地或远端跟踪开发分支（不切换主检出分支），首次纳入建立唯一仓库负责人身份且不创建会话。
- `hive_resolve_issue_owner({ spaceId, issueNumber, kind, repository? })`：只读解析主单（归协调仓）与业务单（归显式指定的目标仓）的完整归属；按 `spaceId` + 完整仓身份（`host/owner/repo`）+ 工单号隔离，同名仓或同号工单不串空间，不持久化工单表。
- `hive_list_spaces()`：只读返回全部空间及协调仓（主会话归属）、业务仓、持久化绑定信息与负责人原生会话入口，不重新发起认证或唤醒模型。
- `hive_consult_owner({ spaceId, repository?, question, consultId?, ticket?, requesterLabel? })` 在多仓协作空间需要用工作区 ID 或完整 `owner/repo` 指定业务仓。主管可以从协调工作区咨询业务仓负责人。首次咨询创建只读会话，后续复用。忙碌时可集中接收多项普通请求，每条答复按原请求分别回投。咨询不占开发名额，也不会启动开发。

- `hive_list_ready_queue()`：只读查看所有空间共享的就绪队列及每项排序理由，并分开可派发项、未授权就绪项和已暂缓项；依赖未满足的工单不在队列中，排序不调用模型。
- `hive_takeover_issue({ reference })`：在绑定工作区的原生主会话中，按完整引用（`owner/repo#N` 或 `https://github.com/owner/repo/issues/N`）接管一张 GitHub Issue，展示范围与启动条件；按用户原意区分登记与开工，同一工单去重。可以口语交办，也可以简短回应上一轮提出的具体安排。常见说法直接识别，其他表达由已配置的语义模型判断。派发复用接管时的判断，仍检查撤回、暂停和任务依赖。父单默认展开明确关联且未完成的各级子单（原生 sub-issues、正文任务清单、明确标注的子单行），按完整仓库标识 + 编号去重；已关单只作证据，正文普通引用不派发，未绑定或归属不明项列入缺口待核实。用户可在同一指令中用「只处理 #N」「排除 #N」「只接管主单」限定范围；单仓空间无需启用多仓协作。
- `hive_query_issue_progress({ reference })`：查询已接管工单，更新关联流水并按可用的只读回执刷新工单状态（不新建工单或会话），同时只读附带当前受管执行席位与人工停止门闩状态（人工停止/连续只读提问保持原因，不触发同步或补位）。
- `hive_plan_iteration({ spaceId, references })`：对一批完整工单引用集中分析依赖与冲突。每张工单只读一次，按涉及仓库打包负责人交接（每仓至多 1 个信封，不逐单唤醒、不创建会话）；返回仓库/负责人、前置依赖、互斥资源、联合验证组与业务/技术变更。开工、业务变更确认与负责人交接只来自当前原生用户消息或 #19 已登记接管授权，模型参数不能标记开工/确认；无授权证据时为只读讨论计划。业务变更在用户确认精确变更 ID 前保持阻塞；即使已授权，重大技术调整仍列入待通知；未收到明确开工指令不派单；用户要求协商时按每仓一次经 #31 负责人会话交接并回投回执。
- `hive_continue_issue({ reference })`：仅在登记的空间总管主会话中、当前真实用户消息本身是对同一完整工单引用（`owner/repo#编号` 或 URL）的明确继续指令时调用；复用 `continueManagedIssue` 的持久键与原生「继续」投递，每个停止门闩至多解除一次。短 `#N`、疑问/否定/讨论、其他会话或普通会话均拒绝；其他工单不动（T60a Q113）。
- `hive_pause_space({ spaceId, reason? })`：按当前用户明确指令暂停空间。暂停后不再派单、不再自动补位、停止自动推进，其他空间不受影响；绑定、配置、工单与全部记录原样保留。
- `hive_archive_space({ spaceId, reason? })`：按当前用户明确指令归档空间。不再调度，并退出 `hive_list_spaces` 默认视图（传 `includeArchived` 可见）；现场、配置与记录全部保留。
- `hive_resume_space({ spaceId })`：将暂停或归档的空间恢复为进行中，重新参与调度与默认视图；暂停/归档期间保留的绑定与记录不变。
- `hive_unbind_space({ spaceId })`：按当前用户明确指令「解除绑定空间 X，<在途工单去向>」解除绑定（移除空间登记）。在途工单去向未明确时拒绝执行，去向只取当前用户指令句原话、不由模型补写；去向记录逐单持久化并读回校验后才移除空间登记（失败保留空间可重试）。移除后仅空间登记消失：原生会话、Git 分支、工作树目录、工单、执行登记与工作树登记一律保留，不做任何自动资源清理；队列视图将已移除空间标注为「已解除绑定，不再调度（仅保留历史记录）」；释放的工作区可重新绑定到新空间。四个变更工具都要求当前回合直接指令指名动作与目标空间，且调用会话为绑定工作区内的原生主会话；转述、疑问、条件句或模型改指目标均拒绝且零写入。
- `hive_list_models({ spaceId? })`：只读列出宿主已有模型与推理强度，以及各角色（空间总管、仓库负责人、执行、独立审查、技术裁定）的有效模型来源。
- `hive_configure_model({ role, spaceId?, followGlobal?, provider?, model?, reasoningEffort? })`：仅在当前用户消息明确要求时设置全局默认或仓库独立模型值；仓库可重新跟随全局。不会切换任何原生会话的模型。
- `hive_update_owner({ spaceId, repository?, displayName?, avatar?, responsibility?, supplement? })`：原位编辑永久负责人的显示名称、短文本头像、职责与补充提示；保留负责人 ID、已有原生会话、`read-only` 权限与工具行为，不创建会话、不调用生图。新配置在后续咨询中通过负责人章程生效。协调工作区的普通主会话可按 `repository` 选择目标业务仓。业务仓工作区的普通主会话只能配置本仓，拒绝无来源、其他空间来源、负责人自身及其下层执行者。

模型配置复用宿主已有模型与推理强度目录：默认空间总管为 Astra，其余角色为 Sol；仓库可跟随全局或保留独立值，全局变化只影响跟随者。执行角色模型只在新执行会话创建时应用，原生主会话保留用户手选，不按难度自动选型。
- `hive_assemble_final_candidate({ main, repo })`：为指定主单的一个仓库组装唯一最终交付 PR（复用有效证据，目标前进时只复验受影响部分）；只准备候选，不合入正式分支。
- `hive_approve_main_delivery()`：把当前原生用户回合里的整条明确指令「批准交付 main=<host/owner/repo#N> repo=<host/owner/repo> candidate=<完整40或64位SHA>」登记为分仓批准；无参数，仓库/目标/候选全部来自真实用户消息，只覆盖点名的仓。
- `hive_deliver_main_delivery({ main, repo })`：只对已有批准登记的仓，按精确候选经受保护合入契约合入其绑定正式分支，并读回证明合并提交；不接受调用方给出的候选或目标。
- `hive_settle_main_issue({ main })`：逐仓复核真实交付，全部可用才关闭主单；部分交付保持主单开放并刷新交付摘要，不确定的关单结果零重发。
- #183 / M8：主管按原单要求分别核实**报告**（已发布回执）、**PR**（真实 PR 与固定候选/目标读回）、**正式合入**（远端双亲包含证明）、**发布**与**部署**（独立核实动作回执）；仅报告或 PR 的任务不追加合入/发布/部署条件，要求部署或发布但尚待批准/未核实回执时主单保持开放。负责人入口只读交接、主管入口核实后关单；关单前核档只等待已有必要记录，不等待关单后才会产生的回执。核验不授予合入、发布、部署许可，也不重放已成功动作。
- `hive_adjust_inflight_scope({ reference })`：在总管主会话中明确追加、修改（替换）或取消当前迭代的工单。只认直接用户指令（`owner/repo#主单 追加 #N`、`… 取消 #N`、`… 修改 #N 为 #M`），讨论、条件、否定、转述、工单正文和模型参数都不授权。取消只标记指定范围，保留原接管记录、开工意图和已完成成果；记录受影响负责人与通知意图（实际送达由 T59b/#83 联验），不写 GitHub。
- `hive_check_external_changes({ reference })`：对已接管工单（含已纳入计划的子单）重新只读核对 GitHub。错字和不改变要求的补充可参考；外部新增子单、扩需、删功能或降低验收要求进入待确认；同账号人工关单或来源不明的关单暂停该工单核实，只有与真实仓、工单、最新关单事件 ID、操作者和时间匹配的已保存 Hive 关单回执才不误报。验收/接口/权限等上下文的小改、前置依赖增删也按待确认处理。不自动扩大范围，也不自动恢复工作。可信变更只使受影响的计划项失效，旧回合结果不放行，相关迭代继续。
- `hive_exchange({ spaceId, target, message, ticket?, kind?, version?, evidence?, contractChange?, requestedWrites? })`：与同空间的其他执行者或仓库负责人直接交换版本与联调证据，不等待总管逐层转发。交流与答复按 `exchangeId`、完整工单和两个原生会话绑定；并发答复不串单，契约变更追溯到原单的接管流水；越界写入、跨仓契约或需用户决定的范围请求交给已登记的总管，缺少总管时登记待处理。只发送消息，不改变接收方工作区、权限、席位或开工状态。
- `hive_preview_main_cleanup({ main })`：只读读取已落盘的交付摘要和工作区登记，列出可回收、保留和已不存在的执行工作树与迭代分支及依据，并附带当前 `cleanup` 动作独立核权判定（不调用模型）、预览摘要指纹 `planDigest`、长期空闲可归档会话候选与最近独立清理回执。
- 人专用命令 `/hive-cleanup-auth show|pending|preview|approve|execute|reject|revoke <host/owner/repo#编号>`（不注册为模型工具，模型不能改策略或代替确认）：先只读预览，`approve` 仅绑定当前 `planDigest` 与策略修订记录一次性限时授权（默认 30 分钟）；`execute` 执行前重算现场，策略或预览变化、明确禁止时一律拒绝。
- `hive_start_issue_review({ reference, reviewer })`：由已登记的总管主会话指定独立审查者，从 GitHub 读取工单原文并将固定候选、原文及六项审查要求送到该审查者的原生会话。简报回执写入 `reviews.json`。结果未知时，重复调用查找原生回执。
- `hive_deliver_research({ reference, summary, findings, pendingDecisions, publish? })`：复用已有接管身份，为无代码调研工单记录带摘要的交付正文、证据条目（工作区文件附 sha256）和未决事项；按内容摘要去重并保留修订。默认只生成并保存本地草稿；仅当当前用户消息本身是明确发布指令时才发布已有备稿版本的一条评论并读回回执，发布不会新建或替换报告，不创建 PR/集成分支。

就绪队列按人工优先级、可解锁的后续工单数（多者优先）、续做（优先）、进入就绪队列时间（早者优先）、完整仓库标识和 Issue 编号逐级排序。所有空间共用同一队列，不设空间权重；依赖未满足的工单不参与排序。可解锁数只计已纳入、仍在等待且只差本前置的后续项。续做只认上游受信的恢复标记，开工意图单独记录；只有可派发段交给名额补位，未授权或已暂缓项单独展示。名额补位默认十席、全局不分仓，同一工单只占一席；释放一席只补一单，独占资源冲突只跳过该项，缩容不抢停。人工优先级的调整入口属于后续看板工单。

依赖按产物解除：上游在正文声明 `Hive-Artifact`（产物路径、SHA-256、证据），下游声明 `Hive-Requires`（前置完整引用、产物名、最低版本、可选接口）。只有产物文件真实可读、摘要匹配、版本满足、接口存在且来源未过期时才放行对应任务。产物记录上游标题与正文（去掉声明行）的实质内容摘要，因此可以先产出文件再发布声明；上游之后实质变化、仅自测通过、产物过期或版本不足都会显示原因并继续等待，无依赖的工单不受影响。进度查询会用同一已接管计划重新核对前置与产物，只更新可用性，不扩大范围，也不重新请求开工。

远端持久化前会移除 URL 中的用户名、密码、query 与 fragment。账号判定区分三层证据：远端 owner 是资源归属、Git `user.name`/`user.email` 是提交作者、`.ghswitch`/`credential.username` 是配置值；首版只对 canonical `github.com` 执行宿主 PATH 上可信的 `gh api --hostname github.com user --jq .login`（剥离包括 `GH_ENTERPRISE_TOKEN`/`GITHUB_ENTERPRISE_TOKEN` 在内的 token 与进程环境 `GH_CONFIG_DIR`，仅从格式受支持的仓库 credential helper 提取 `GH_CONFIG_DIR`，不执行仓库配置的任意 gh 路径；来源异常或认证失败均不回退到进程环境的其他账号），实时返回登录名才标记「已核实」。其他远端仍可只读展示与绑定，不发起认证请求，账号标为未验证/未知。

绑定数据持久化在 `$DSH_HOME/data/dsh-ghost-hive/spaces.json`，单工单接管记录在同目录的 `intakes.json`，执行会话记录在同目录的 `executions.json`，独立审查登记在同目录的 `reviews.json`，工作树记录在同目录的 `worktrees.json`；收件箱提醒投递状态在 `reminders.json`，业务决定在 `inbox-decisions.json`，整条事项时间线的已读版本在 `inbox-reads.json`。存储使用原子写入（测试可通过插件 `stateDir` 覆盖）。多仓协作空间以 `coordinationRepo` 和 `businessRepos` 保存协调仓和业务仓，旧版单仓记录仍可读取。

T30 的独立审查按六轴核对原需求与原生测试证据，把问题交回原执行会话修复复审。初审之外最多三轮修复复审，第三轮修复复审仍未通过即等待独立裁定。原执行会话在干净候选上用前台 Bash 运行验收测试。命令首行可写 `# [HIVE-TEST]`，也可将 `description` 设为以 `[HIVE-TEST] ` 开头。审查引用测试命令即可。宿主记录 Bash 退出码、执行前后一致的提交与对应的原生调用。审查者用 `hive_submit_review_round` 引用命令，同一命令的多次运行以原生结果事件序号 `nativeSeq` 区分。候选变更后使用新候选的测试证据。合入仍需对固定候选单独核权。

### 主管交办和自动跟进

主管先读原工单、验收范围和依赖，再通过 `hive_read_project_map` 对照业务仓职责。只读查询和规划不会唤醒负责人。主管正式交办时，Hive 复用已有简介，缺失时请目标仓负责人补建，同仓在途请求合并。归属已确定的单可以继续执行。简介完成或异步失败会通知现任主管。

`hive_query_issue_progress` 分开展示负责人收件、开工校验、调度阻塞和执行回执。旧业务仓根单缺少归属时，Hive 会在实际调度中核对原始用户消息、当前主管、仓库绑定及原工单。已有计划、主子关系、在途执行、变更或撤回时不自动改归属。可安全恢复的任务仍需负责人收件，并通过正常调度才能执行。

派发失败时，Hive 按工单和开工回合向主管反馈原因。普通排队不催办，内部通知不授予开工权限。普通会话发起的业务仓独立单继续由本仓处理。

### 独立工单的直提与交付

`hive_request_direct_final_pr({ main, target? })` 为指定工单递交一个最终 PR。单仓空间由登记的主管会话操作。多仓协作空间里的独立业务单由原接管会话在该业务仓的绑定工作区操作。工单纳入主单后改走主单的集成流程。同仓可以并行处理多张独立单，每张分别核对原始需求、测试、独立审查、目标分支和候选提交。

直提以绑定的开发分支为目标。Hive 核对仓库的读取和推送地址，读取最新目标提交，再用 `git merge-tree` 检查冲突。存在冲突时暂停递交，解决后重新验证受影响的内容。更新候选沿用原 PR 编号，保留历史，并读回新提交。创建结果未知时先只读核实，避免重复递交。

直提和审查通过都不授予合入权限。默认由用户在原生会话中给出完整指令 `批准合入 repo=<host/owner/repo> target=<branch> candidate=<完整 SHA>`，由 `hive_approve_final_merge` 登记。口头转述、旧回合和不完整的候选号均无效。若用户已设置允许自动合入的策略，Hive 按当前仓库、目标分支和候选重新核权。明确禁止优先。候选改变时，旧批准失效。

`hive_merge_approved_final` 在写入前复核账号、目标、候选、分支保护、必需检查和工作记录。合入后读回合并提交的两个父提交及目标分支状态。关单前需核实合入回执已存档，且交付内容仍在目标分支。关单事件的账号、时间与本次操作必须一致。结果不明时保留现场并优先只读核实。合入批准不包含发布或部署许可。

### 逐仓交付与主管验收

`hive_assemble_final_candidate` 按主单和仓库汇总候选。`hive_organize_repo_delivery` 逐仓检查范围、依赖、联验、工作记录与用户授权。某仓需要补证时，符合条件的其他仓库可以先行。

人工批准时，在主管会话中完整输入 `批准交付 main=<host/owner/repo#N> repo=<host/owner/repo> candidate=<完整 SHA>`。`hive_approve_main_delivery` 只为指定仓库和候选登记批准。`hive_deliver_main_delivery` 交付已批准的版本，候选变化时重新核实受影响的内容和授权。

`hive_settle_main_issue` 核对各仓实际结果和适用联验。只完成部分交付时，摘要保留各仓 PR、版本和待处理事项，主单保持开启。成功合入的仓库保留原回执，不重复合入。

### 交付后清理

T39 的交付后安全清理由回收内核（`lib/cleanup.js`、`lib/cleanup-store.js`）与只读入口 `hive_preview_main_cleanup` 组成：`planDeliveredCleanup` 只读核对本轮登记的归属、活动与成果，逐项给出回收/保留/已不存在与原因；`reclaimDeliveredResources` 只执行已证明安全的回收，每步写前从原登记复核活动/席位/审查/交付/会话集合与目标，工作树先于迭代分支；范围只能来自可信接管计划，调用参数不能扩大；整体交付复用完整计划与摘要指纹核对，执行前重新读取可信范围，范围变化则零删除。只有交付已整体核实、登记与绑定仓库一致、无未提交改动或占用、会话恢复有可复查证据、分支提交已在本地交付目标内时才回收；任一条件不能证明即保留并说明。`git worktree remove` 不带 `--force`，不切换/重置/清理主检出，不触碰远端分支、GitHub 或原生用户数据。忽略文件未证明可再生产、stash 不可读、存在原生会话但没有 `sessionRecovery` 适配器证据时均保留（见 Q51 的目录删除后会话恢复限制）；分支按刚核实的旧值条件删除，核对后移动的分支不会被强删。多轮之间按空间 + 工单范围隔离，其他轮次资源不动。

在 `dsh-ghost-hive` 的 overlay 中设置 `autoCleanup: true`，可在 `hive_settle_main_issue` 核实完整交付后进入自动清理流程，但仍须按 `cleanup` 动作独立策略核权（支持 `manual`/`allowlist`/`model`/`full` 四档与禁止优先，独立于开工、合入及命令许可，沿用 `/hive-start-auth` 设置）：未获独立授权时状态为 `unauthorized` 并完整保留现场；获准后也只回收已核实可清理资源。默认关闭，每轮结果记录到 `cleanup.json`，清理授权与执行回执独立记录到 `cleanup-authorization.json`。

清理获准后，只有所有关联执行（`settled`、无持席、无未确认投递）、审查（`passed`）、仲裁（`concluded`）工作全部结束且原生事件最后活动距今超过 `cleanupSessionIdleMs`（默认 24 小时）的执行/审查/仲裁会话，才会经原生 `workspaceRegistry.archiveSession(sessionId)`（不带 `stopActivity`）归档：保留会话历史与工作区席位记录；等待中、回合未结束、用户置顶（pinned）、`cleanupKeepSessionIds` 指定保留、其他空间/未结束工作仍引用的会话与普通会话一律排除。

独立授权模型（#114）：`dsh-ghost-hive` 经宿主官方 `auxiliary-model` 任务 `hive-authorization`（偏好行 `auxiliary-model-hive-authorization`）独立选择开工/合入/清理/发布/部署的模型档授权模型与推理强度，只影响授权判断，不修改执行模型、监督配置或原生 Auto Review。显式插件配置仍最高优先；未选择或解析失败交原生人工审批，允许、拒绝、畸形回执与服务故障沿用既有授权结果，每次至多调用一次，不重试、不自动放行。详见 `plugin/dsh-ghost-hive/docs/DETAIL.md`。

T55b 的人工变更识别是内部接口（`lib/manual-change.js` 与审查登记的 `manualChanges` 流水）：它对照登记的执行分支、起点与候选提交读取真实工作树，识别未提交改动、登记外提交（不按 Git 作者推定来源）与远端已保存变化（先核验 `git remote get-url --all` 的**生效读取地址**全部匹配登记身份——原始 URL 正确但生效地址被 url 重写改到错误仓同样拒绝——再 `ls-remote` 只读观察，不取回、不重置；不符、不可解析或信息不足时零误连、结果待核实）。未提交文件、人工提交与引用一律原样保留；可解释的候选前进经 `acknowledgeManualChanges` 登记复验范围（失效的原生测试与被触及的审查结论）后重绑定候选；冲突或意图不明时只暂停该工单审查并通知（无真实送达回执时通知保持待送达），不继续使用失效证据，现场恢复后解除暂停并留痕。审查通过后再出现未提交、已提交或远端-only 变化时，同一检查把该候选结论标记为待复验（`reverification`）：旧轮次与 Git 历史不动、不自动开新轮、不假称重新通过，现有交付门禁阻止旧证据继续使用；远端-only 变化只暂停受影响远端递交，本地只读复验不受影响。下游递交消费者经证据可用性入口 `reviewEvidenceGate` 核对：暂停、待复验或候选不一致即阻止并记录原因。

T34 的合入冲突处理是内部接口（`lib/merge-conflict.js` 与 `merge-conflict-store.js` 登记的 `merge-conflicts.json`），不新增模型可见工具；受保护合并的实际入口必须接线 `conflictStore`，已知阻塞不可被未接线的调用悄悄绕过：受保护合入在真实试合并/远端快照/合并回执任一路径发现内容冲突时，先把拒绝登记为冲突记录（真实冲突文件、与已合入候选的重叠、原始 PR 与尝试回执、两仓归属），路由只指向已登记原生目标——普通冲突交后合入工单的**当前**执行会话（不广播 originalSessionId 或历史谱系），通知经 `deliverConflictNotices` 以固定 requestId（持久键 `hive:conflict-notice:<id>:<session>`）先持久化后发送、结构化接受才算回执、失败只读 probe 核对、无可信回执保持待交不虚报，同一（冲突,目标）并发只发一次；仓内设计/契约面冲突交该仓负责人；跨仓接口冲突只按**显式登记**的同空间可信关联协调相关仓负责人（缺关联先交本仓负责人并待核实，未绑定的“关联仓”拒绝，绝不广播所有仓）；产品或超授权变化只把相关合入标 `pending-decision`，零修改。决定与解决走可信入口：`decideMergeConflict` 只接受协调主会话的 `user-decision`（产品待决，须为当前原生用户回合证据：完整冲突 ID+明确动作+实际范围）或路由目标会话对应本次通知的 `owner-decision`（回执须匹配已实际投递的持久键），模型参数、任意 ID 或主会话内模型回合/普通问答不替代批准；`resolveMergeConflict` 校验登记人（普通路由=当前执行会话，其余=协调主会话）并要求 `assertOrdinaryResolution` 的真实试合并证据——解决提交是原候选后代且为本工单现场 HEAD、tip 上非本工单文件零变化、前序合并提交全在历史里、前序受影响验证在解决后试合并树上复验通过。入队门禁按持久读取区分“已解决仍待合入”与“已合入归档”：resolved 状态仍阻塞该执行链，重入候选必须就是经实际复验的解决 SHA、记录的解决 tip 等于当前已核验目标 tip、且审查最后一轮同 SHA 通过（独立提交 C 即使有单独审查也零写入不入队；目标前进须按新 tip 重新核验解决）；解决候选真实合入后冲突记录带实际合并回执归档（closed），后续候选不再受该冲突门禁。验证：`node --test tests/merge-conflict.test.mjs` 与 `node scripts/run-merge-conflict-check.mjs`。

T35 的下游失效返工是内部接口（`lib/downstream-rework.js`、`lib/downstream-rework-store.js`）：它把 #30 的计划身份与 #42 的已合并/已关单回执合在一起，只把早于新需求版本的合并证据判为失效；本轮漏验或原需求未满足时，凭可信父子台账重开原单，沿用仍可用的执行会话做增量修正，并保留未受影响成果；独立新需求或交付后新缺陷只生成新关联单，不重开原单。`hive_check_external_changes` 与 `hive_query_issue_progress` 在既有重排后把计划写入 `rework.json` 并显示门禁；`downstreamDeliveryGate`/`reworkDeliveryGate` 在返工完成前或最终候选仍引用失效证据时阻止交付，正式合并与关单路径也可读同一台账；原因不明一律 blocked。没有获准的重开/建单适配器时只读规划并等待获准。
T31 的独立裁定是内部接口（`lib/adjudicate.js`、`lib/adjudicate-store.js`，持久化 `adjudications.json`），同样不新增模型可见工具：只有 `adjudication-required` 的审查可开裁；裁定者血缘经宿主原生会话列表核实，独立于原执行者与原审查者双方；裁定证据必须指向审查台账的真实轮次与问题。误审只记录纠正依据；漏修经 T19 派发路径退回原执行会话（退回稳定键先于外部效果持久化，仅原生回执落定）；方案不可行与需求歧义经正式内部交接给已登记的仓库负责人会话/总管主会话（无法定位或无回执保留待交，不虚报已通知）；无法裁定则停止的审查交用户。同一现场（相同候选）或存在未决裁定时拒绝重新开审。裁定从不放行结果、不授权合入、不改需求、不重置轮次、不绕过失败测试。

## Web 项目空间页

左侧栏「项目空间」入口打开 Ghost Hive 主面板，顶部依次为任务看板（默认）、收件箱、巡检结果、自动化、项目空间、设置。任务看板（T42a）默认展示全部空间的分组任务列表：按空间、迭代（主单）、仓库、工单展开，支持按空间、迭代、仓库、状态筛选并突出待办；行内展示当前工作、可核实进度（计划就绪/纳入的绝对计数，无验收清单时显示未知，不推算百分比）、执行模型、成员数、运行时间与最近实质进展；顶部显示正式占用、实际活跃成员、排队、待处理、今日完成与监督状态。看板为只读衍生：数据全部来自接管记录、执行登记、共享就绪队列、容量入口与原生会话事实等已接入证据，普通 DSH 会话不计入，无证据如实显示未知，看板自身不做任何持久化。口径：迭代分组用持久计划的可信完整主单键（同号跨仓不混，独立单为未分配）；执行模型只取原生登记会话的实际模型（总管/接管的发起模型不展示）；活跃成员以原生运行状态与执行谱系为准，空闲、历史与普通会话不算；最近实质进展只认实质性事件，普通接管/进度查询不算；今日完成只认已核实关单（CLOSED）且发生时间在今日，席位释放只代表回合停稳，不算工单完成；排队名次只给正式可派发段，暂缓项单独展示。收件箱（T45）默认时间倒序展示同一事件流：全部动态、待我处理、重要变化、交付、系统五种筛选读同一批已保存事件（受管任务事件 + 执行席位/回执等原生回执，收件箱自身不做持久化）；重要变化与待办卡片展示原预期、变化、行动与证据，点击事件经同一完整仓标识定位到任务详情（复用 #54 详情与原生定位），详情流水反查同一事件；普通进展（接管、进度查询）不生成提醒，重大变化在 DSH 内通过宿主原生非唤醒通知主动提醒空间总管主会话，首次提醒在事件保存后立即发出、不等额外复核（回合进行中延后、不打断），目标只认同空间唯一且仍在所属工作区的主会话、绝不回退接管的发起会话，发送前落封条、重启只核对不重发，已解决的重大事件仍保留提醒历史；席位预留与已派发按原生回执区分。每行另提供「与总管讨论」（T43b，Ghost-Hive#55）：把带完整工单引用（完整仓库键+编号+标题+链接）的模板追加到所属空间总管原生会话的待发送草稿——追加先于跳转，保留已有文字与附件（`whenDraftExists: 'append'`），不自动发送、不接管、不执行；跨空间仅定位对应总管会话。总管只认已明确 claim 的证据：该行接管记录的总管主会话，且该会话仍是绑定工作区成员（#19/#49 注册表核对）；仓库负责人会话（#31）不是总管，过期行、消失会话或无可信目标时在当前看板界面给出真实回执（写入失败或定位超时另按实际回执/待核实提示），不跳转、不写任何其他会话。看板另提供紧凑「未接管单转交」入口：显式选择已有空间并输入完整工单引用（复用 `parseIssueReference` 契约），目标仓必须已绑定该空间，经只读 `hive/handoff` 端点复核后同样只追加草稿——不接管、不建单、不执行、不另开会话。收件箱另提供业务决定（T47a，Ghost-Hive#62）：同意、拒绝、选方案、补充意见按稳定事件 id 只作用于本条事项并保留历史，独立台账不写任务、执行或提醒存储；已读与等待超时都不批准，满额只显示等待原因、不自动扩容，DSH 工具权限仍走宿主原生审批；复杂事项可直接打开来源会话或原始工单，或经 #55 的可信总管路径带草稿讨论（只追加待发送草稿，保留已有文字与附件）。设置页（T44b）提供全局容量与补位控制：预设 5/10/15/20 或自定义值，可应用为仅本轮生效的临时调整或持久默认值（两者独立，重启后默认值保留、临时调整清空且不自动补位）；全局暂停持久到用户明确恢复（重启后仍暂停、零自动派发），只拦新派发/补位，不打断在跑任务，恢复后只按上限补空位；派发前最后一道门槛按当轮 pause/有效席位复验，暂停或缩容后尚未投递的轮次只释放本轮席位；看板「正式占用」在暂停期间显示「已暂停补位」。每行还提供两个原生控制（T43c）：「停止」先核对原生取消回执与实际平静度，报错、被拒或回合未停稳一律留待核实，绝不把 cancel 结果当成功，并只读撤回该登记仍排队的 Hive 已登记请求，席位只在原生屏障（agent 空闲＋子代理树停稳）齐备后释放；「继续」只在门闩落栓时出现，按「每次真实门闩一个稳定持久请求键」投递一条真用户消息，同一门闩至多解除一次，由标准复核只补发一轮续做。

**取消正式工单**　需要稍后继续时用「停止」。要结束 Hive 对工单的跟进，在「任务看板」点击行内「取消」，或勾选多张后点击「批量取消」。核对空间、仓库和编号，可填写原因，再确认。`hive/cancelIssues` 逐单处理，运行中的工单需要先停稳并释放席位。仍有参与会话、无法核实停稳或归属发生变化时，该单保留在当前列表，请按提示核实。

取消成功后可在「取消历史」查阅。取消不会删除提交、PR 或工作树，也不计为完成或解除依赖。取消主单会停止通过该主单自动派发，未选中的子单保留。取消的旧轮次不能从看板继续。

**重新接管同一工单**　在原主管或所属主会话表达重新安排的意愿，例如 `重新接管 owner/repo#18 并开工`。只登记时用 `重新接管 owner/repo#18，暂不开工`。多仓可发送 `按顺序重新接管并开工 org/edge#24 和 org/api#531`，新一轮按本次指令安排，仍检查实际依赖和开工授权。GitHub 已关闭时需先重开。子单沿用原主单归属，主单也已取消时先重新接管主单，再点名需要恢复的子单。旧执行记录和取消历史保留，原工作树按既有规则核验复用。

默认只在 Hive 取消。勾选「同步关闭 GitHub Issue」后，Hive 会核实绑定仓库、账号和工单，尝试以 `not_planned` 关闭对应 Issue。远端失败或结果未知时，本地取消仍有效。请在 GitHub 核对，重复取消不会再次提交关单请求。

「项目空间」页可新建空间、编辑空间名称/图标/颜色、选择协调工作区、绑定业务工作区、编辑仓库显示名与开发分支。页面通过插件声明的 `hive/*` Remote 端点读写同一份 `spaces.json`（看板使用只读 `hive/board` 端点，每行「停止/继续」经 `hive/stopIssue`/`hive/continueIssue` 落到当前受管会话的原生停止与唯一一次明确继续，见 T43c，收件箱使用只读 `hive/inbox` 端点），并只使用宿主主题令牌；不改变仓库归属、不重新采集凭据。仓库负责人原生会话已建立时可直接打开该会话；首次咨询由仓库会话调用 `hive_consult_owner`（#31），Web 与真实会话一致性在 T60a 联验。

## 可选本地监督（T49）

对已受管工单按需启用本地监督：通过宿主自己的 LLM 服务（`ctx.llm.stream`）与**独立的监督模型选择**（不读取普通 Agent 默认模型）调用，不另建模型路由；服务地址与凭据由 Host 的 provider 配置管理，监督模块不接受 URL 或凭据。全局开关优先于每工单开关，任一关闭都不发请求且不校验模型配置；每次检查只发送最小证据（工单键、验收摘录、进展、变更、投影后的测试条目与事件类型），不占正式任务名额、不建常驻会话、不写 Git。关闭或服务不可用时派发与续做照常，状态分别记为 `disabled` 与 `unavailable`（原始 provider 错误正文不入库）；恢复后补查上次成功检查以来的重要变化。内部接口见 [`plugin/dsh-ghost-hive/lib/supervisor.js`](plugin/dsh-ghost-hive/lib/supervisor.js)，监督记录持久化在 `supervision.json`。

### 跨空间巡检结果与原始历史（#120）

生产监督每次真实检查（成功或不可用）完成后，把一条有界结果摘要追加到插件 `stateDir/inspection-history.json`（version 1，按到达顺序编号 `inspection-<seq>`）。台账按 `spaceId` 独立保留最近 **1000** 条：某空间追加第 1001 条时只淘汰**该空间**最早已有摘要并累计该空间的淘汰数，其他空间的保留记录不受影响；重启后从磁盘重新校验并继承该上限。摘要只保存工单、角色、巡检状态、监督结论、原因/发现/建议、读取证据、变化、监督模型与会话 ID，**不保存原生会话日志**。因此淘汰摘要不会删除或改写宿主原生监督会话及其事件日志，原始历史仍可按需查询。

跨空间 Web 页签「巡检结果」调用只读 `hive/inspectionHistory`：默认只看当前可见空间（归档/移除空间不显示），按空间、状态、结论、角色、关键词与时间范围筛选同一批台账记录，默认最新在前并分页；同时返回每个可见空间的已保留数、容量与已淘汰最早数。`hive/inspectionSession` 只按留存记录 id（由服务端解析出真实会话 ID）或已登记的原生监督会话 ID 读取原始历史（经宿主 `sessionController.events` 冷读，不写任何存储）；未知记录、记录的会话被替换、非已登记监督会话、原生会话不可用均明确失败，不伪造历史，也不把配置/请求上下文投影到原始消息中。Web 详情展示原生用户/监督回复原文与只读工具调用名；「定位监督会话」只调用原生跳转；「在监督会话继续追问」先经同一端点复核会话，再以 `whenDraftExists: 'append'` 把带工单与上一轮结论的追问模板追加到该监督会话的未发送草稿（保留已有文字与附件），随后定位；不自动发送、不执行修复、不改任务状态或监督开关。

验证：`node --test tests/inspection-history.test.mjs tests/inspection-history-remote.test.mjs`；隔离真实 Host + Web 端到端检查见 `scripts/run-inspection-history-check.mjs`。

### 单目标巡检控制（#121）

「巡检结果」页签顶部列出当前可见空间的受管巡检目标，每个目标可单独暂停/恢复巡检或立即巡检，经 `hive/inspectionTargets`、`hive/inspectionSetTargetPaused`、`hive/inspectionCheckNow` 落到生产监督服务。暂停只跳过该目标的周期、事件与立即巡检，不改执行登记、开发会话、席位或其他工单；恢复保留水位线与监督会话关系，下一次检查沿用原原生监督会话。所有重叠的周期、事件与立即巡检共享同一并发槽池：选中后先同步预留目标，同一目标在检查或排队期间不会被第二次发起，全局同时进行的检查数不超过监督并发上限；全局巡检关闭时立即巡检不会发起模型请求。目标列表、暂停与立即巡检均沿用巡检历史的可见空间范围，归档/移除空间的目标不可见也不可控制。

验证：`node --import <host-resolve-hooks> --test tests/inspection-control.test.mjs tests/client-factory-smoke.test.mjs`。

T50b 起，模型只提出结构化建议（单独一行 `[HIVE-SUGGESTION]`，散文不当指令）。Hive 按已保存证据逐条核实：遗漏依赖只对照接管记录已声明的前置，重复执行只认同一登记内的重复身份（同一投递已占席或已成功时保留原回执，由既有稳定投递键守卫阻止第二次投递）；已核实项只交负责人走既有复核路径，优先级、需求、验收、合并、发布与扩容建议只转交负责人或用户，不自动变更任何一项。

## 全局状态入口（T42b）

左侧栏「项目空间」行尾内联展示全局状态（Ghost-Hive#53）：正式任务占用与待处理数量直接取自与看板顶部相同的只读 `hive/board` 快照和同一口径（成员数与任务名额分别统计，普通 DSH 会话不计入），数字永远与看板一致，不另行推算。点击该行直达任务看板页（排队、今日完成、活跃成员与监督状态），只在该入口被点击时归位看板，不干扰其它返回路径的筛选与层级。入口在 Web 应用打开期间持续后台轮询（只读、无守护进程；看板页面关闭不停止更新，回到窗口立即补刷，后台标签页跟随浏览器节流节奏）；侧栏分别显示自动调度与监督状态，悬停可查看详情。行尾同时展示与看板顶部监督卡同一来源的监督状态（同一 `hive/board` 只读快照）。生产监督台账是唯一当前状态源：区分 `disabled`（全局开关主动关闭，界面显示「主动关闭」）、`waiting`（已开启且已配置模型但尚未完成首次真实检查，显示「待首查」）、`offline`（意外离线，最近一次生产检查失败且中断未恢复，显示「意外离线」）、`online`（最近一次真实检查正常；刚由离线恢复时显示「已恢复」，恢复标志与恢复时间一并返回）以及 `unavailable`（无生产监督服务或未配置 provider/model 的「未接入」口径）。每工单局部开关、非当前受管工单的历史台账与设置页的按需探测都不会冒充全局当前状态。普通轮询只读 `board` 快照与持久台账，从不启动模型、不触发扫描或提醒；提醒沿用台账稳定 interruption 与既有提醒封条（主动关闭将打开的中断收束为 `closed-by-user` 并入系统历史，不再发提醒；重复离线共用同一 open interruption，只提醒一次；恢复后中断标记 `recovered` 与 `recoveredAt` 保留在台账与收件箱可核对）。在「设置 → 巡检模型」分别选择监督和独立诊断模型，也可从「巡检结果」直达。保存后下次检查生效，清除后回到宿主显式配置，未配置时不自动选模。宿主配置同时支持扁平 `supervisorEnabled/supervisorProvider/supervisorModel/supervisorTimeoutMs/supervisorFallbackMs` 与嵌套 `supervision.{enabled,provider,model,timeoutMs,fallbackIntervalMs}`：冲突时显式存在的扁平键优先，嵌套键补缺，二者均未设时默认 `enabled=true`。生产监督、按需/周期报告的模型选择以及设置页能力诊断共用这一解析结果；报告授权与基础统计独立于监督开关，监督关闭或离线时基础统计与既有派发照常，重启后沿用持久台账最近一次真实检查状态。

## 按需工作报告（T52a）

`hive_space_work_report({ spaceId, from?, to?, regenerate? })` 只为一个空间生成工作报告，时间范围为可选的 `[from, to)`。调用者必须先被授权：原生调用会话须是该空间的主会话、已绑定原生工作区的成员（且 cwd 一致），或该空间执行谱系中已登记的会话；`spaceId` 只收窄目标，跨空间或猜参数在读取统计和调用模型之前即被拒绝。统计是与任务看板、收件箱相同的持久证据的纯投影：接管记录、共享事件派生（普通进展/待处理/重要变化/交付/系统）以及执行席位和原生回执；另一个空间的记录只计入排除数，不进入统计或模型提示。没有时间戳的事件单独计数，不硬塞进所选范围。

报告的基础统计总是返回。可选的模型总结通过宿主 `ctx.llm.stream` 使用当前生效的监督模型，不读取普通 Agent 默认模型。模型不可用或失败时，结果保留完整统计并显示「报告模型不可用，当前仅显示基础统计」，可再次调用并传 `regenerate: true` 重试；再次失败仍保留统计，绝不自动切换到收费或其他空间的模型。生成报告不占正式名额、不建会话、不写 Git。

内部接口见 [`plugin/dsh-ghost-hive/lib/report.js`](plugin/dsh-ghost-hive/lib/report.js)。

## 可选周期工作报告（T52b）

`hive_configure_periodic_report({ spaceId, enabled, intervalMinutes? })` 由用户在原生主会话中**显式选择**是否为某个空间开启周期报告；默认全部关闭，未配置空间的调度检查是零成本空转，不调用模型、不投递。开启需通过与按需报告相同的调用者授权（空间主会话、绑定工作区成员或执行谱系会话，子代理拒绝）。启用后按间隔（默认每日 1440 分钟，最少 1 分钟）检查：只有该空间自上一份报告以来存在新派生活动时才生成一份报告，经宿主原生非唤醒通知投递给空间总管主会话（发送前落封条、重启只核对不重发）；无活动不发送空报告；随时可显式关闭，关闭（或重开替换配置）立即中止进行中的摘要生成并取消尚未登记/投递的旧运行（每次 await 后复核配置仍是当前条目；已提交的封条按事实核对，不重发）。报告统计与 模型总结复用按需报告（T52a）的同一实现与显式配置的监督模型，模型不可用时投递保留完整统计与精确提示，绝不切换收费或默认模型。配置变更必须由**当前回合真实用户消息**中的直接指令驱动（#27 同款窄解析）：指令须写明空间（完整 id 或唯一精确名称）、开启或关闭与可选间隔（如「每 60 分钟」「每日」），且与调用参数完全一致；讨论、疑问、转述、否定、定时触发或模型伪造一律拒绝并零写入。`hive_periodic_report_status({ spaceId? })` 只读台账（配置、游标、最近运行与通知状态）：显式 spaceId 需先通过同一空间授权（拒绝即报错、零泄漏），省略时只列出调用者已授权的空间及其运行记录。台账持久化在 `periodic-reports.json`（version 1），运行记录有界保留最近 50 条。

内部接口见 [`plugin/dsh-ghost-hive/lib/periodic-report.js`](plugin/dsh-ghost-hive/lib/periodic-report.js)。

## 诊断设置（T58a）

设置 →「Ghost Hive 诊断」只读汇总调度、原生会话、远端、监督、工作树与待恢复数量，显示最近错误及影响，并按能力分别给出处理建议（某一能力不可用不牵连其他能力）。可展开有界诊断日志，并复制已脱敏的诊断文本。数据只来自现有持久化记录与原生会话服务，不启动服务、不建会话、不调用模型；宿主响应、页面和复制文本只包含白名单字段，凭据、带凭据 URL、路径、会话标识与高熵令牌统一脱敏，未接入或不可读的来源明确标为未知而不是零。实现见 [`lib/diagnostics.js`](plugin/dsh-ghost-hive/lib/diagnostics.js)、[`lib/diagnostics-service.js`](plugin/dsh-ghost-hive/lib/diagnostics-service.js) 与 [`client.js`](plugin/dsh-ghost-hive/client.js)。

## 重查与重试（T58b）

诊断设置页中每条关联单一工单的最近错误都带「重查」：严格只读核对（复用 #27 同一现场分类，但不回填、不取消、不放席位、不重发；已成功不重发，结果不明先核实并保持等待，日志中观察到落地只报告）。每条错误携带从真实记录派生的失败身份指纹；重查判定「可安全重试」后出现「重试草稿」——页面从不直接投递：只读校验指纹与当前可信投影完全一致、分类处于 #27 redispatch 窗口、#55 总管认领成立后，把预填恢复指令追加到总管会话的未发送草稿；真人发送后由 `hive_recover_issue_execution`（#27）在**同一工单锁内**复验错误身份（草稿尾部「诊断错误依据 kind|code|deliveryId 指纹」子句，沿用户原话进入；失配拒绝且绝不退级为无限定自动重投，无子句的既有恢复指令保持原行为）并执行或拒绝。伪造键、旧页面按钮（版本已变化）、跨空间/绑定失效一律零新增投递；人工门/待答/已关闭照旧拦截，失败保留原因。工作树与监督错误只支持只读核对。全部结果白名单投影+脱敏。实现见 [`lib/recheck.js`](plugin/dsh-ghost-hive/lib/recheck.js)。

GitHub 离线（T54a）时只保留已授权且上下文完整的存量任务（内部接口 `lib/offline.js`、`lib/offline-store.js`）：同一工作树可继续本地修改、测试、审查与提交，远端变更、新接管及依赖远端证明的操作等待，未知操作按远端处理。离线登记保存需求摘要、授权指纹、工作树起点与已保存回执；重连只读核对需求、提交与回执，已成功的动作不重发，未知回执保持待核实、不当作完成，授权范围变化交当前用户，不自动推进。已登记离线 episode 未 `reconciled-ready` 时，自动续做先做一次同样的只读 reconcile（任何变化或未知都等待，不中断本地工作）；`hive_query_issue_progress` 是最小可信原生入口，仅在当前回合窄全匹配指令（`核对 owner/repo#N 的离线现场` 及同义，不匹配「接管」措辞）下、在任何计划形状（含真实依赖主单）上都先执行核对再考虑依赖复核，并在同一会话回读原因。

## 安装（隔离 profile 示例）

```sh
dsh plugin --profile <profile-name> add /absolute/path/to/plugin/dsh-ghost-hive
```

## 验证

```sh
# 单元测试（Node 内置 test runner）
node --test tests/*.test.mjs

# #16 单仓回归：真实 DSH 0.3.0-rc.4 Host + 原生 Web UI + 重启 + 拒绝路径
node scripts/run-binding-check.mjs

# #17 多仓协作：协调仓指定、目录外业务仓、同名仓/同号工单隔离、升级与重启
node scripts/run-multi-repo-check.mjs

# #49 项目空间设置页：隔离真实 Host + 原生 Web UI + Chrome 39227 后台会话
node scripts/run-space-settings-check.mjs

# 负责人咨询验收：首次建会话、多来源排队、去重、逐一回投、原生列表续聊、重启复用、负责人配置编辑与跨空间拒绝
node scripts/run-consult-check.mjs

# #52 任务看板：四页导航默认看板、空态、真实接管行、筛选、未知信息与重启持久化
node scripts/run-board-check.mjs

# #59 收件箱：五种筛选共用同一事件、默认时间倒序、重大变化四要素、原生主动提醒、
# 双向定位与重启不重复提醒（隔离真实 Host + 回环模型 + 一次性 Git）
node scripts/run-inbox-check.mjs

# #55 看板转交主会话：两个真实空间、前置草稿/附件追加保留、跨空间定位、未发送、
# 失败回执可见、已有行为回归与重启
node scripts/run-handoff-check.mjs

# #62 收件箱决定与讨论：逐项同意/拒绝/选方案/补充意见、已读不批准、满额不扩容、
# 讨论仅追加草稿、跨空间来源会话/原始工单定位与重启恢复
node scripts/run-inbox-decisions-check.mjs

# #61 历史到期：30 天后清除历史、保留未决任务且读取不返回过期记录
# （隔离真实 Host + 探针读取同一 hive/inbox 生产推导，第 1/31/45 天夹具）
node scripts/run-expiry-check.mjs --out docs/evidence-expiry

# T15 隔离端到端验收：完整引用接管、去重、模型切换、明确开工、进度查询与重启
node scripts/run-intake-check.mjs

# T16 隔离端到端验收：父单展开、已关单证据、普通引用、跨仓缺口、限定子集与排除
node scripts/run-parent-subset-check.mjs

# T17 隔离端到端验收：产物解除依赖、版本与证据、过期/不匹配、无关单继续
node scripts/run-artifact-check.mjs

# T20a 就绪队列：逐级平局、重复输入、跨空间混排与真实存储读取
node scripts/run-ready-queue-check.mjs

# T20a 真实 headless DSH Host：两个空间、原生工具、正反例与重复运行
node scripts/run-ready-queue-host-check.mjs

# T20b 容量与动态补位：全局十席、逐席补位、独占资源跳过与缩容不抢停
node scripts/run-capacity-check.mjs
# T44b 容量与暂停补位：5/10/15/20 与自定义、临时/持久隔离、暂停持久与恢复补位
node scripts/run-capacity-controls-check.mjs
# T60a 交互与接管联合联验（#85）：草稿发出才接管、容量+提优按队列补位、负责人编辑后三入口同一会话、
# 原生/看板停止只读问答不恢复、总管查询原因与只继续其中一单
node scripts/run-t60a-joint-check.mjs --out /tmp/hive-t60a-evidence

# T18 工作树准备：一次性裸远端 + 独立检出，核对起点、主检出不变、失败保留与幂等续接
node --test tests/worktree.test.mjs

# T29 迭代集成分支：同号隔离、远端前进不打断、显式同步保留人工改动、单仓双子单共用本轮分支
node --test tests/iteration.test.mjs

# T19 派发并复用执行会话：真实隔离 DSH Host，核对重试复用、待答占席、原生压缩续跑、
# 用户明确另开、不可恢复时保留原关联与宿主不变；含 T20b 单 Host 容量补位
node scripts/run-dispatch-check.mjs

# T41 模型继承与仓库覆盖：两个合成模型与不同推理强度，核对角色默认、全局跟随、
# 仓库独立值、重新跟随和原生主会话手选不变
node scripts/run-model-check.mjs

# T49/T50a 本地监督、语义检查与告警（同一隔离 Host，含 T19/T20b 回归）：
# 复用宿主模型入口、全局/每工单开关、故障降级仍可调度、恢复后补查重要变化、
# 五分钟兜底只查有新信息的受管任务、离线中断只提醒一次
node scripts/run-dispatch-check.mjs --out docs/evidence/supervisor

# T50b 建议核实与权限（同一隔离 Host，含全量回归）：结构建议正反例、已核实依赖、
# 已成功身份不二次投递、优先级/扩容只转交负责人、队列与已保存存储字节不变
node scripts/run-dispatch-check.mjs --out docs/evidence/supervision-suggestions

# T53a 首次向导：复用现有模型/监督/空间配置，可跳过、可后补；不扫描目录、
# 不命名节点、不接管工单（同一隔离 Host，含看板回归）
node scripts/run-onboarding-check.mjs

# T30 独立审查与修复复验
node scripts/run-review-check.mjs
node scripts/run-review-host-check.mjs

# T55a 恢复与 T55b 人工修改：隔离 Git 工作树、裸仓及原生派发复核
node --test tests/worktree.test.mjs

# T24a 隔离端到端验收：总管会话追加、替换、取消在途范围，记录保留与只读 GitHub 核对
node scripts/run-inflight-scope-check.mjs

# T24b 隔离端到端验收：普通说明、实质变更待确认、同账号/来源不明关单暂停、Hive 回执核对
node scripts/run-external-change-check.mjs

# T25 隔离端到端验收：两迭代局部重排、旧回执不放行、同号隔离、容量入口与重启
node scripts/run-replan-check.mjs

# T30 独立审查与修复复验：隔离 HOME/DSH_HOME/Documents + 真实 Git 工作树与测试，
# 核对首轮放行、问题拦截、原执行者修复复审、三轮止损与无合入授权

# T30 真实 Host 链路：真实 DSH 会话/血缘/fork、Agent 工具事件、原执行会话修复与下一提交复审

# T51 停滞纠偏与复审隔离：无收益重复先纠偏、再独立分析、确认后停止自动推进；审查期间仅上报
node scripts/run-stall-check.mjs --out docs/evidence/stall

# #214 跟进仍无进展后的监督核实与诊断分流（普通遗漏回原角色，反复无进展升级独立 Sol）
node --test tests/supervision-followup-escalation.test.mjs

# T60c 监督与报告联验（非浏览器模式默认使用隔离临时 profile 与回环模型，--out 建议指向 /tmp 新目录）：
# 也可显式加 --browser 走既有 127.0.0.1:39227 浏览器（由浏览器独占负责人执行）。
node scripts/run-supervision-joint-check.mjs --out /tmp/hive-t60c-joint

# T52a 按需工作报告：真实工单/事件统计、空间与时间隔离、模型总结、
# 模型故障保留统计并可重试（隔离真实 Host + 回环模型 + 一次性存储夹具）
node scripts/run-report-check.mjs --out docs/evidence-report

# T52b 可选周期工作报告：默认关闭、显式启用/关闭、有活动才生成、无活动不发送、
# 模型降级、重启保持且不重发（三次真实 Host 启动 + 注入时钟 + 原生用户回合）
node scripts/run-periodic-report-check.mjs --out docs/evidence-periodic-report

# T48 空间暂停/归档/解除绑定（模型无关）：暂停停派、归档退视、在途去向 gate、
# 解除绑定只移除空间登记且工单/执行/工作树登记保留、重启持久化与重绑定
node scripts/run-space-lifecycle-check.mjs

# T48 真实隔离 DSH Host：原生生命周期工具、默认视图、直接指令 gate 正/负例、保留证据与重启
node scripts/run-space-lifecycle-host-check.mjs

# T21 依据成果自动续做：模型无关隔离演示（真实 git 工作树证据，监督关闭路径）
node scripts/run-resume-check.mjs

# T23 手动恢复中断派单：真实隔离 DSH Host，关页仍跑、重启零投递、回合中中断后手动核对现场（僵尸回合收尾、
# 休眠 Agent 带证释放、丢失回执核回不双跑）、人工停止/待决保留、幽灵投递授权重投、保全门槛另开与拒绝
node scripts/run-recover-host-check.mjs
# T22 人工停止、问答与继续：真实隔离 DSH Host，原生停止门闩、连续只读提问、
# 明确继续只解除一次、旧排队指令撤回、人工超额不抢停与低于上限才补位
node scripts/run-manual-host-check.mjs
# T43c 看板原生停止与明确继续：真实隔离 DSH Host + Chrome 39227 独立后台标签，
# 从看板点击停止/继续，核对门闩一致、只恢复一次、占席不改、关面板无副作用
node scripts/run-board-control-check.mjs
# T21 真实隔离 DSH Host：停稳监听自动续做、指纹去重、稳定投递键递进、
# 原会话续做与只读 gh 最终复核
node scripts/run-resume-host-check.mjs
# T58a 诊断设置：隔离 Host + 合成记录，核对页面、日志与复制的脱敏结果
node scripts/run-diagnostics-check.mjs --out docs/evidence/diagnostics

# T58b 重查与重试：真实隔离 DSH Host，五个诊断场景（已成功不重发、不明先核实、
# 安全重试显示实际结果、人工停止/已关闭拦截、脱敏与无关任务不动）
node scripts/run-recheck-check.mjs --out docs/evidence/recheck

# T32a 单仓直提最终 PR：隔离 /tmp 一次性夹具（真实 Git + 裸远端 + 可信适配器契约的本地夹具），
# 核对唯一最终 PR、目标前进冲突保持待处理与复验取代、回执待核实/匹配、无合入授权
node scripts/run-release-check.mjs

# T32a × #40 只读联合验收：接入 #40 已固定适配器真实实现（inspectRemoteHead 对裸远端），
# 覆盖写入后回执丢失/第一次只读列表暂空、一单多单门禁、已创建后目标冲突
node scripts/run-release-joint-check.mjs

# T31 隔离端到端验收：六个隔离执行/候选夹具覆盖五类裁定结论、退回稳定键纪律与正式交接
node scripts/run-adjudication-check.mjs

# T31 真实 Host 链路：三方原生会话血缘、四轮复审停止后的独立裁定与正式交接
node scripts/run-adjudication-host-check.mjs

# T33a 执行 PR：隔离裸仓 + 合成 PR CLI，核对审查门禁、目标集成分支、候选/分支/远端一致性、
# 幂等递交、创建不等于集成与全拒路径
node scripts/run-execution-pr-check.mjs

# T37 按批准版本合入正式分支（#46）：隔离裸仓 + 严格合成 gh，复用 #38 唯一最终 PR 登记，
# 核对原生用户回合批准绑定精确候选、批准后变 B 拒夹带、目标新增冲突暂停、
# #41 真实受保护合入适配器全路径、合并提交父节点证明、关单事件归因与零发布权限
node scripts/run-final-merge-check.mjs

# T37 真实隔离 Host 链路：真实 DSH Host + loopback 模型，原生用户回合经 approveFinalMergeFromNative
# 读取真实会话事件完成批准（来源绑定 seq/time），普通对话与引用包裹反例零登记
node scripts/run-final-merge-host-check.mjs

# T55b 人工修改：真实 Git 工作树与裸远端，核对未提交保留、登记外提交复评、
# 冲突暂停/恢复、远端身份核实后只读观察、通过后待复验标记与零误连、
# 通知待送达语义与未受影响路径
node scripts/run-manual-change-check.mjs

# T35 下游失效返工：真实 Git 仓/裸远端 + 严格合成 gh，核对失效只按版本、
# 可信台账授权重开、会话复用、成果保留、新单分流与交付门禁
node scripts/run-downstream-rework-check.mjs

# T35 隔离 Host：原生工具接线、持久交付门禁与只读返工规划
node scripts/run-downstream-rework-host-check.mjs

# #224 执行会话按需复用：隔离真实 Host + 合成 Git 工作树，实测同会话 A→B→A 普通返修归位、
# 真实前台 # [HIVE-TEST] 证据归属、并发与回滚，以及不安全切换另开新会话并保留原成果
node --test tests/reuse/executor-reuse.test.mjs tests/reuse/host-output-guard.test.mjs
node scripts/run-executor-reuse-host-check.mjs --out <全新的输出目录>
# 输出目录非空/为符号链接时拒绝且不删除；核心证据见 docs/evidence/executor-reuse-host-core/
# 本机嵌套 sandbox-exec 不可用：核心 Host 仅在隔离临时目录用 synthetic-core 跑功能；
# workspace-write 实测失败关闭与局限见 docs/evidence/executor-reuse-boundary-refusal/

# T59c (#84) 失效返工与裁定联合链：真实仓/裸远端 + 白名单一次性合成 gh，核对旧组合不放行、
# 原单重开、未受影响证据保留、同源会话增量修正、三轮复审失败只进独立裁定
#（不重置轮次、不绕过失败测试、产品歧义交用户）
node scripts/run-rework-adjudication-chain-check.mjs

# T36 隔离端到端验收：单仓多单/跨仓最终交付候选，核对一单最终 PR、证据复用、
# 目标前进按影响复验、冲突显式解决、联调缺口不宣告完成与各仓候选单独核对
node scripts/run-final-candidate-check.mjs

# T38 隔离端到端验收：单仓多单+跨仓分仓批准，核对部分合入不关主单、候选变更重验、
# 整体核实后归因关主单、交付摘要与零越权写入
node scripts/run-main-settle-check.mjs

# T38 真实宿主入口：隔离 profile + 回环模型 + 严格合成 gh + 真实一次性裸仓，
# 校对生产插件注册的批准/交付/关单入口，成功批准与普通讨论/错误空间/未批准仓零写
node scripts/run-main-settle-host-check.mjs

# T54a GitHub 离线：本地修改/测试/审查/提交继续、远端操作等待；
# 重连只读核对需求/提交/回执，已成功不重发、授权变化交用户；
# 已登记 episode 守护自动续做，进度工具可作显式核对入口（窄指令）
node scripts/run-offline-check.mjs

# T54a 真实隔离 Host：正常派单、离线登记、断网重连、需求变化交用户、
# 自动补位不绕过、零远端写（严格合成 gh + 回环模型）
node scripts/run-offline-check.mjs --host

# T54b 模型限流与认证（#74）：429 遵守 Retry-After / 401 提示用户 /
# 403 共享额度暂缓 / 500 退避 / 成功回合恢复，隔离 Host + 回环服务
node scripts/run-model-limit-host-check.mjs

# T27 迭代协调（计划层演示）：双仓批量、单次读取、每仓一次交接、证据绑定授权与越界回执
node scripts/run-coordinate-check.mjs

# T27 迭代协调（真实 Host 端到端）：原生会话工具调用、两仓负责人交接与回执、只读边界
node scripts/run-coordinate-e2e.mjs

# T28 执行者直接联调：隔离真实 Host，核对直连交换、并发答复不串单、契约追溯、
# 越界升级、负责人回投与权限/工作区不变
node scripts/run-exchange-check.mjs

# #34 受保护串行集成合入：隔离真实 Git/Host + 原生回执，核对协调人快进验证、负责人确认、
# 普通冲突由后合入单原执行者解决、跨仓/契约或超授权变化只暂停相关合入
node scripts/run-integration-merge-check.mjs

# T39 交付后安全清理：一次性裸远端 + 真实工作树，核对单仓直提与多仓迭代分支回收、
# 脏树/占用/会话恢复无证据时保留、主检出不变与跨轮隔离
node --test tests/cleanup.test.mjs
node scripts/run-cleanup-check.mjs

# T39 正式只读预览（可选模式；默认 #47 路径不变）：真实隔离 Host 调用
# hive_preview_main_cleanup，核对保留未知项、零关单、零登记修改、零删除
node scripts/run-main-settle-host-check.mjs --cleanup-preview --out docs/evidence/cleanup-host

# T32b 隔离调研交付夹具：接管身份复用、证据校验、去重/修订、拒绝路径与线程读回
node scripts/run-research-delivery-check.mjs

# T32b：在既有 T15 真实隔离 Host 流程上增加调研交付/发布阶段（gh 仍为本地夹具）
node scripts/run-intake-check.mjs --research --out /tmp/hive-research-host-evidence

# T59a 单仓跨项实际交付（#82）：同一已绑定单仓空间两条隔离真实 Host 链——唯一代码单
# 接管→已审精确候选→恰好一张最终 PR→原生明确总管批准→#46 生产保护合入与归因关单；
# 无代码调研单接管→既有审阅备稿→明确用户授权发布→#39 工单评论证据回写、无 PR。
# 两个反例：仅讨论回合的合入尝试零写；伪造发布参数无明确用户指令零写。
# 真实一次性裸仓 + 严格合成 gh（REST 与 issue 子命令两套 CLI），真实 GitHub 零写。
node scripts/run-single-repo-delivery-check.mjs --out /tmp/hive-t59a-evidence

# 隔离卸载/重装/30 天流水清理与显式清除验收
node scripts/run-retention-check.mjs

# 组合态（停用/核对/卸载保留/显式清除/第1-3-45天先清后读）隔离 Host 验收（不占浏览器）
node scripts/run-exit-copy-b-check.mjs
```

各场景覆盖范围见[验收摘要](docs/VERIFICATION.md)。

迭代协调（#33）见[验收摘要](docs/VERIFICATION.md)。
各场景覆盖范围见[验收摘要](docs/VERIFICATION.md)。

各场景覆盖范围见[验收摘要](docs/VERIFICATION.md)。
