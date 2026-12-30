---
name: deploy-release
description: 发布 Ghost Hive 的 GitHub Release 和 DSH 插件安装包。
disable-model-invocation: true
---

# 发布 Ghost Hive

只在用户发起正式发布时执行。使用 `Ghost233/Ghost-Hive` 的默认分支及已经合入并通过验收的提交。创建 PR、合并或推送开发分支只推进代码交付。

1. 确认 `gh api user --jq .login` 为 `Ghost233`，仓库为 `Ghost233/Ghost-Hive`。通过 `gh repo view Ghost233/Ghost-Hive --json defaultBranchRef` 取默认分支，核对工作区干净、当前提交等于远端目标提交。记录提交 SHA。
2. 从 `plugin/dsh-ghost-hive/package.json` 读取版本。首版为 `0.1.0`，以后以最新正式 Release 为基准递增 patch，每一位满 10 向左进位，例如 `0.4.9` → `0.5.0`。需要改版本时先通过 PR 合入并验收，再继续发布同一个已合入提交。
3. 先运行 `node --import ./scripts/h217-resolve-hooks.mjs --test tests/owner-async.test.mjs` 和 `node scripts/run-consult-manager-host-check.mjs --async-owner`。确认默认只读负责人能接续办理，首个任务提交前后续回合已返回，主管收到真实提交号。缺失、跳过或失败时停止发布。
   通过后运行 `node --test --test-concurrency=3 'tests/**/*.test.mjs'`，保留引号让 Node 递归选择顶层及子目录用例。变更影响 Host 或交付时，复用对应 isolation runner，记录真实结果。核对公开候选没有本机日志、凭据和待公开截图。
4. 从仓库根运行 `npm pack --dry-run --json ./plugin/dsh-ghost-hive` 核查清单。应含 Host 入口、Web 客户端、Cordis 配置、运行库、locale 和图标。用 `mktemp -d` 建独立目录，在同一提交运行 `npm pack ./plugin/dsh-ghost-hive --pack-destination <临时目录>`，核对包内版本和 `dsh-ghost-hive-<版本>.tgz`。
5. 以 `v<版本>` 为 tag。发布前读取远端同名 tag 和 Release。若 tag 已存在，只允许续用指向同一提交的记录。否则在已核对的 SHA 上创建 annotated tag 并推送该 tag。用 `gh release create <tag> <tgz> --repo Ghost233/Ghost-Hive --verify-tag --title <tag> --notes-file <发行说明>` 发布。说明使用公开且已经验证的内容。
6. `gh release view <tag> --repo Ghost233/Ghost-Hive --json url,tagName,isDraft,isPrerelease,assets` 读回，核对 tag 和 tarball、正式状态与下载 URL。验收归档保留包 SHA-256。网络失败时先读回 tag 和 Release，Release 已存在且仅缺包时上传同一 tarball。遇到不同提交或内容冲突时保留现场并记录证据。
