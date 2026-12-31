# 任务登记与收尾

在目标工作树根运行。先完成 AGENTS.md 的 Git 基线检查并查看现有任务，能复用就不新建环境。每个开发任务使用新的简短 ID，允许字母、数字、下划线和短横线，以字母或数字开头，最长 64 个字符。不要填凭据、环境变量、连接串、个人信息或自由文本。

```bash
pnpm -s maintenance:task list
id="issue-1234-$(date +%s)"
pnpm -s maintenance:task start --task-id "$id"
pnpm -s maintenance:task status --task-id "$id" --status testing
pnpm -s maintenance:task allocate --task-id "$id" --slot .next
```

start 返回当前 HEAD、分支、工作树数量、已有目录、可用空间和 archiveDir。所有工作树通过 Git common dir 找到主工作树下的 `.phoenix-maintenance/`。此目录及子目录权限 0700，记录 0600，Git 忽略，不能提交。锁为目录 flock，读共享、写独占，临时文件 fsync 后原子替换。主工作树和此目录须保留。分离的 Git 管理目录及裸库不支持。

allocate 在主工作树 tmp/phoenix-tasks 下新建随机私有目录，返回实际资源路径和独立创建凭据。仅在构建或测试明确使用该路径时分配。可选 .next、node_modules、cache、intermediate。不要移动已有目录到这里。普通开发目录、已存在的资源和人工登记项只能追踪。

```bash
pnpm -s maintenance:task add --task-id "$id" --kind port --path 4173 --new --exclusive --expires 2026-12-31T18:00:00+08:00
pnpm -s maintenance:task touch --task-id "$id" --path 4173
# 核实原服务身份且已正常退出后记录释放
pnpm -s maintenance:task release --task-id "$id" --path 4173
```

service、container 填不含秘密的短启动标识，port 填端口。directory、worktree、build、dependencies、environment、history、log、intermediate 填已存在的规范绝对路径。用 kind 表示用途。新建项显式加 --new，确有独占权才加 --exclusive。登记创建时立即执行 add，之后用 touch 更新使用时间。release 只变更记录，不终止进程。服务身份、起始时间和使用方须人工复核。

## 临时 Docker 资源

创建临时容器或镜像时，在非秘密标签中记录项目、任务、代次、所有者和用途，例如 `phoenix.project`、`phoenix.task`、`phoenix.generation`、`phoenix.owner`、`phoenix.purpose`。所有者使用可追溯的责任角色标识。标签只作线索，实际归属还须核对任务登记、启动记录和完整 Docker ID。

容器通过现有 `container` 类型登记短启动标识，在私有证据账簿绑定完整容器 ID 和镜像 ID。镜像及工具未支持的类型在同一账簿记录完整 ID、来源摘要和引用关系，禁止伪装成可回收目录。记录依赖与可重建依据、创建时间、末次使用时间、证据指针和摘要。保留时写明原因、接手责任人、截止时间及复核条件。共享基线、未知归属和无法确定截止的资源保留并说明原因及下次复核责任。镜像无自动过期。

正常完成、失败和中断均由执行者逐项对账登记与实际状态。任务完成时，非执行者独立核查持有人、依赖、唯一数据与证据，确认瞬态容器可由获准执行者安全关闭，或由明确责任人接手保留并记录截止时间。只有独立确认安全关闭，或明确接手责任及期限后，瞬态资源才计为收尾通过。未确认时保留现场和责任记录，任务保持 `pending_acceptance`，失败或中断沿用对应状态。超期候选每日只读扫描并交治理执行者复核，沿用测试环境 3 天复核阈值。具体删除条件见[清理策略](cleanup-policy.md#docker-资源边界)。

## 完成

保留可打开、非空、脱敏的验收记录和治理报告，分别登记。下例的 dir 取自 start 输出。验收尚未结束时保留 pending_acceptance，失败或中断用 failed 或 interrupted，需要人工处理用 retained。不得在等待验收时声明 accepted。

```bash
dir='<本任务 start 输出的 archiveDir 绝对路径>'
if [[ -n "${dir:-}" && "$dir" == /* && -d "$dir" ]]; then
  pnpm -s maintenance:task add --task-id "$id" --kind evidence --path "$dir/validation.md" --new
  pnpm -s maintenance:task add --task-id "$id" --kind report --path "$dir/governance.json" --new
  pnpm -s maintenance:task status --task-id "$id" --status pending_acceptance --verified
  pnpm -s maintenance:task check --task-id "$id"
  pnpm -s maintenance:cleanup --task-id "$id" --dry-run
else
  printf '%s\n' '请将 dir 设为本任务 start 输出的现有 archiveDir 绝对路径。' >&2
fi
```

验收已通过、验证已完成且允许进入复核时才运行下列命令。状态命令每次重新声明确认项。reclaimed 由成功执行生成。已完成但还要留用时省略 --reclaimable。无可回收资源时无需申请回收。

```bash
pnpm -s maintenance:task status --task-id "$id" --status completed --verified --accepted --reclaimable
pnpm -s maintenance:cleanup --task-id "$id" --dry-run
```

状态包含 active、testing、pending_acceptance、completed、failed、interrupted、retained、reclaimed。状态、验收与验证是操作者的声明，脚本核实归档文件的身份和可读性，无法判断验收内容真伪。最终报告写明验证命令及结果、未执行项、证据位置、已处置资源和实际空间变化、保留理由与下一次复核条件。
