# 工作树复核

`pnpm -s maintenance:worktrees --deep --retain origin/main` 使用本地保留引用解析出的固定提交，不抓取远程。若引用不存在，显式指定已核实的保留分支。快速模式的缺失大小表示未知。

读取 `git worktree list --porcelain -z`，逐树确认实际顶层、Git common dir 和 HEAD。用 `git status --porcelain=v1 -uall --ignored=matching -z` 分开统计修改、未跟踪和忽略项，关闭可选索引写入及 fsmonitor。用 `git merge-base --is-ancestor` 和 `git rev-list --count` 交叉核对提交包含关系。输出包括最后提交、根目录 mtime、登记活动时间、可见进程、独有提交、锁、子模块、证据声明及磁盘块。结束时比对初始清单。

主树、当前树、锁定、缺失、子模块以及 .codex/worktrees 和 .agents/worktrees 路径优先 PROTECTED。路径只作保护信号，其他路径的桌面归属仍需人工确认。活跃任务或已见进程为 ACTIVE，待验收为 PENDING_ACCEPTANCE，本地更改为 DIRTY，独有提交为 UNMERGED。一个主分类可能同时有多个独立风险，须读 JSON 原始字段。

未登记、检查失败、任何忽略项、进程视图不全或未明确释放均需 REVIEW_REQUIRED 或更强保护。只有已登记、独占、已验收且声明可回收、已过复核期并满足检查的普通树才可能显示 RECLAIMABLE。它只表示人工复核候选。目录时间、分支名、合并状态均不能单独决定去留。手工复核时还应查被忽略目录中的配置、数据、证据，检查桌面会话、未归档交付物和使用者。工具不执行移除，不删除分支。
