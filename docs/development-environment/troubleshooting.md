# 故障处理

| 现象 | 安全处置 |
|---|---|
| 找不到 Node 或 pnpm | 使用已安装的 Node 20、pnpm 9，或直接运行 package.json 中的 Python 入口。无需改全局版本 |
| registry-unavailable、unsafe-record、JSONDecodeError | 停止清理。先核对主树、权限、文件完整性和任务负责人。禁止删除登记或重建记录冒领旧资源 |
| BlockingIOError | 另一操作持锁。操作退出后重新读取登记并预览，禁止移除锁或终止其他会话 |
| orphaned-write | 原子替换可能中断。保留 .write-* 及原记录，人工核对后另行处理。有效记录仍可读取 |
| incomplete-process-visibility、another-writer-possible、process-in-use | 当前环境无法证明独占。保留资源。不得修改宿主配置、停止他人进程或模拟完整可见性来执行真实回收 |
| stale-plan、identity、mount、link、archive、unknown 类阻断 | 检查变更来源、归档、Git 与实际挂载。保留不明文件，重新确认范围和授权，禁止扩大路径白名单 |
| pendingPlan、manual-recovery-required | 打开私有 journal 下相同计划 ID 的 JSON。completed 是确认完成的资源，current 可能只完成一部分，quarantine 可能有替换文件。保护隔离目录、登记和证据，人工比对后另行决定恢复，不要清空现场或改写计划 |
| 部分扫描或某工作树无大小 | 核对超时、权限、路径缺失和嵌套挂载。缺失值不能算 0。以独立只读审计复核，不更改权限或解锁工作树 |
| 测试缺少 unshare、用户命名空间或 mount 权限 | 报告隔离条件不足，在受支持的 Linux 测试机复核。禁止改用真实缓存或删除安全检查 |

排查时只分享错误类别和必要的脱敏路径。工作树基线变化、引用移动、会话活动或磁盘预警均需重新审计。所有异常路径都应给出未完成项和复核条件。
