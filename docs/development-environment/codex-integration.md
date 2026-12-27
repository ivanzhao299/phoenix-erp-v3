# Codex 集成

本机 WSL 进程和 `codex --version` 均对应 0.174.0，`codex features list` 的 hooks 为 stable / true。精确项目路径的信任级别是 trusted。未读取会话正文或变更全局配置。

按 [OpenAI Hooks 文档](https://developers.openai.com/codex/hooks/) 使用独立的项目 `.codex/hooks.json`。项目受信任与单个 Hook 获准运行是两项检查。新定义或修改后的定义需在支持的客户端中单独审核信任。配置已落地，未替用户批准，没有证据证明本轮桌面进程已重新加载或触发。未启用定时器。

1. 开发任务开始由 AGENTS.md 引导主代理显式运行 start。问答、恢复会话和进度更新不会自动生成任务，不把 SessionStart 等同于一次新开发任务。
2. 登记变更时若有 CODEX_THREAD_ID，使用其摘要在私有 sessions 目录关联最近任务，不存原始会话 ID。Stop 按输入的 session_id 匹配，或使用调用者显式设置的 PHOENIX_TASK_ID。没有匹配、不同工作树、非 completed、继续回合或异常均静默返回。客户端若不提供相同标识则走手动检查。
3. 命令从 Git 根定位脚本，设置 3 秒超时，只读单个关联和任务记录，不读取 transcript。仅对已标 completed 且验证、验收、报告或资源仍待处理的任务返回 systemMessage。不返回 block、退出码 2 或续轮提示，不注册 Interrupt。重复执行没有写入和循环。同一未收尾任务仍可能重复提示。
4. 结束时主代理依据实际工作结果显式登记状态、证据和报告。可验证的兜底命令为 `pnpm -s maintenance:task check --task-id <ID>`、`pnpm -s maintenance:cleanup --task-id <ID> --dry-run`。实际回收独立授权。Stop 不执行这些写入，也不推断整项工作已完成。

隔离回归用真实 hooks.json 命令从子目录调用，验证连续 Stop、stop_hook_active 和跨会话隔离。只读手工复测可向 `python3 -IB scripts/maintenance/stop.py` 的 stdin 传入 `{"hook_event_name":"Stop","stop_hook_active":false,"session_id":"unmatched"}`，应返回空对象。

## 桌面端复核（2026-12-27 06:04，UTC+8）

本线程来源为 Codex Desktop，运行端 0.174.0。会话于 00:14:43 建立，项目 Hook 于 00:21:53 写入。项目是 trusted，运行端 hooks 功能开启。检查时未发现该定义的独立信任记录。当前线程有一次已结束回合，生命周期记录未见 Hook 事件。可见本机日志在定义创建后未发现与项目 Hook 精确路径匹配的加载或执行事件。该脚本成功时也可能静默，缺少事件不能证明从未调用。

从子目录按原命令模拟两次 Stop 和一次 stop_hook_active，均在超时前返回空对象且退出码为 0。这只证明命令可执行。桌面端是否加载、信任并真实触发均未获证实。未修改全局设置、重启客户端或代用户信任。后续在桌面 Hooks 设置核对精确来源与命令，经用户信任后，在新会话关联独立测试任务，使用缺少报告的已完成测试记录观察单次提示及实际运行事件。此前继续使用显式 check 和 dry-run。

## 新检出验证步骤

根据 [官方 Hooks 说明](https://developers.openai.com/codex/hooks/)，受信任项目会从项目根到当前目录发现独立的 hooks.json，关联工作树还可能使用主检出的对应配置。多个来源可能重复注册。仅保留一个预期来源。定义的信任按哈希记录，脚本正文仍须单独核对。

1. 由用户在 WSL 项目新建桌面会话，查看输入区 **Review hooks** 或 **Settings → Hooks**。检查实际来源、工作目录和 Stop 命令。若该版本未显示此入口，官方 CLI 的交互式 `/hooks` 可用于检查来源，不能据此断言桌面端已触发。
2. 只审核本项目 `.codex/hooks.json` 中的一个 Stop，超时 3 秒，先取 Git 根，再用 `/usr/bin/python3 -IB` 执行该树的 `scripts/maintenance/stop.py`。核对 stop.py 及 common.py 版本，确认只有提示。新定义或变更由用户决定是否信任。不要绕过信任或直接写全局配置。
3. 使用独立测试任务和会话，在测试记录为 completed 且刻意缺报告时正常结束一轮，保存桌面实际运行事件及单次提示。第二会话普通问答应无关，核对两次 Stop 不会产生续轮，用户主动中断另查 Interrupt 行为。不要为测试虚报真实任务完成。无客户端证据时按未证实记录，手动注入事件只算脚本回归。
