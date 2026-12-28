# Hive 仓库 GitHub 账号

用 hive_tools 选择 accounts 组，下一步调用 hive_check_accounts。可传 spaceId 和 repository（工作区 ID、owner/repo 或唯一短名）。省略仓库或指定“全部检查”时逐仓检查。空间不唯一时先核对空间。只报告已固定、待配置、冲突及失败，不把绑定记录当成当前认证，不输出凭据。

只检查时到此结束。用户明确要求固定某仓库时，先核对该仓的绑定和实际远端。优先引导用户到「项目空间 → 对应仓库 → 核对 GitHub 账号 → 固定账号」，由用户选择独立账号、确认提交姓名和邮箱后保存。若用户明确要求在会话内执行，加载 configure-gh-account，逐仓遵循其账号核验、冲突确认、根 .gitignore 和回读要求。禁止把协调仓身份批量套用，禁止超出用户指定范围。

缺少独立账号目录时，使用 configure-gh-account 的账号初始化流程。配置后重新调用 hive_check_accounts 复核。检查不代表具有推送权限。
