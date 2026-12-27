# 凤凰 ERP 开发环境治理

适用于 Linux / Ubuntu WSL 的本地 Git 工作树。用仓库现有 pnpm 9 入口，底层依赖 Python 3.11+ 标准库、Git、Linux procfs。隔离测试还需要 util-linux 的 unshare、mount 和可用的用户命名空间。无需安装 npm 或 Python 包。生产维护、业务脚本、CI 和发布链不调用这些工具。

| 目的 | 在工作树根运行 |
|---|---|
| 每日轻量巡检 | `pnpm -s maintenance:report --quick --top 15 --format md` |
| 每周完整巡检 | `pnpm -s maintenance:audit --deep --timeout 1200 --top 30 --retain origin/main` |
| 工作树安全复核 | `pnpm -s maintenance:worktrees --deep --retain origin/main --format md` |
| 任务清单 | `pnpm -s maintenance:task list` |
| 收尾检查 | `pnpm -s maintenance:task check --task-id <ID>` |
| 只读预览 | `pnpm -s maintenance:cleanup --dry-run`，指定任务另加 `--task-id <ID>` |
| 隔离回归 | `pnpm -s maintenance:test` |
| [历史专项 #721](history-721.md) | `pnpm -s maintenance:history plan` 只读出具计划，`check` 复验，不接受删除操作 |
| 3A-0 隔离演练 | `pnpm -s maintenance:history:test`，只在全新私有 tmpfs 内创建并处置模拟包 |

没有安装定时器。若后续授权调度，可将每日和每周命令作为两个只读作业，错峰运行，失败告警。报告默认写 stdout，进度写 stderr。保存时使用 `umask 077`、`set -C` 和任务启动返回的 archiveDir 下的唯一文件名，禁止重定向覆盖已有证据。仅保留上次完整基线和必要验收快照，历史清理需单独评审。不要把原始路径清单发到外部。

## 读懂结果

- 默认 JSON，`--format md` 供人工查看。快速扫描默认 15 秒，深扫 1200 秒。超时返回已遍历部分，另有子进程硬超时。每约 8 秒报进度。快速模式按遍历顺序截断，无法代表整体分布。每周用完整扫描复核。审计命令还会串行检查 Git，扫描时限独立于每条 Git 命令的时限。
- `disk.partial`、`timedOut`、`errors`、`inventoryChanged` 和 `processVisibilityIncomplete` 必须先看。错误 13 表示权限不足，2 表示路径缺失或变动。遇到挂载点跳过，含沙箱额外挂载。部分报告中的正常空间值不能当作安全结论。Windows C 仅在确认 /mnt/c 为 C 盘映射时取 statvfs，其他情况为未知。
- 每个文件读取元数据，物理量为 st_blocks × 512，逻辑量为 st_size。符号链接只计自身。硬链接按设备和 inode 首次遇见归属，跨目录归属可随遍历顺序改变。工作树主目录含其内嵌工作树，project 仅指主目录，其他分类覆盖全部登记根。父子目录、不同分类、工作树视图均不可相加。Top N 限制最大路径展示，工作树和候选清单保留全部条目。
- `candidates` 只统计归到单一目录的普通单链接文件。排除已识别的备份、镜像、数据库、归档及部分敏感路径。目录可能包含源文件、交付物或其他受保护内容，候选标签不证明可删。`authorizedBytes` 恒为 0。文件块下降、WSL 虚拟盘文件长度和 Windows 可用空间分别核实。
- `scripts/maintenance/policy.json` 控制复核天数和 GiB 预警。达到时间或空间阈值只报告。调试日志、测试输出和构建目录按常见名称或扩展名识别，无法凭文件名鉴定所有数据库或依赖链。未识别项同样不能据此自动回收。

[登记与收尾](task-lifecycle.md) · [清理策略](cleanup-policy.md) · [工作树](worktree-management.md) · [Codex](codex-integration.md) · [故障处理](troubleshooting.md) · [阶段验收](phase-2-verification-report.md) · [第三阶段复核清单](phase-3-candidates.md)

## 新工作树怎样继承治理

从已包含治理变更的提交建立工作树。先在保留检出用 `git rev-parse <起点>`、`git ls-tree -r --name-only <起点> -- AGENTS.md package.json .gitignore .codex/hooks.json scripts/maintenance docs/development-environment` 核对版本和文件。主线合入前，只有明确选择治理候选版本或包含等价变更的起点才能继承。主线合入后仍要核对实际起点，旧分支和旧工作树不会自动更新。不要把主工作目录的未提交文件复制到业务分支。

在新的工作树根运行 `pnpm -s maintenance:task list`，用唯一任务 ID 执行 [登记与收尾](task-lifecycle.md)。同一 Git 仓库共用主检出的私有登记目录，独立克隆各自登记。主检出也必须忽略 `/.phoenix-maintenance/` 且无已跟踪记录，否则写入会失败。只给新工作树加入忽略规则无法解决主检出缺失规则的问题。沙箱若不允许写到主检出，先确认工作区权限，受阻时保留现场，不在各工作树另建登记库。并发遇锁冲突时先读取结果再重试，禁止覆盖或复用其他任务的 ID。

Git 继承只保证文件版本。核对 [Hook 来源和信任](codex-integration.md) 后再判断自动提示是否可用。日常登记和手动核验不依赖 Hook。#721 的只读试点还依赖原始私有证据及固定保留提交，详见 [专项边界](history-721.md)。
