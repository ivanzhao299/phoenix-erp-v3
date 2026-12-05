# Full 发布受控通道立项与操作手册（2026-11-05）

状态：代码与契约测试完成；下一生产窗口须先做真实 PostgreSQL 18 + 等价 Compose 演练。

## 问题与裁决

历史日产蛋修复记录（历史提交 `103542c52` 的 `DAILY_EGG_INBOUND_REPAIR_20261103.md`）记录 full run `#41603777102` 在 `docker compose up api` 因缺少本 run fence/drain 证明而 HOLD，回滚同因失败；当时只能 API-only 重锚定 + Web-only 部署。根因是 Compose guard 与 full body 是否进入 background session 不一致。

候选 A（复用 BackgroundFenceCoordinator）复用已有 PostgreSQL advisory locks、FD9、manifest、CAS、drain receipt、OPEN 和恢复协议，只需模式化成功证据。候选 B（新建 full 专用通道）会复制锁、恢复和审计逻辑，增加并发与回滚分叉风险。裁决采用 A：full 复用同一受控会话；API 是唯一 background participant，Web 由正式双服务 evidence 覆盖。

## 状态机与顺序

```text
READY(active API/Web=Rprev, floor=F)
 -> full binding(previousRuntime=Rprev, configFloor=F, target=T)
 -> FENCE + advisory locks + API drain
 -> PRE evidence -> begin transaction -> migration receipt gate
 -> pull/pin -> (receipt 已存在时幂等 schema-first) -> switch API -> switch Web
 -> Compose up API/Web -> POST/startup/live evidence + main/CAS
 -> OPEN(target=T, active API/Web=T) -> READY(floor 仍为 F)
```

full record 的 `previousFloorSha` 表示上一运行时 revision，`configFloorSha` 表示配置 floor。这样连续 full 发布不会把已 OPEN 的 target 错当成 floor。criticalFiles 变化仍必须走既有 API-only floor re-anchor；full 不隐式重锚定，也不接受 same-floor 重启伪装。

### Web 单独发布后的全量发布

一次成功的 Web-only 发布会更新 Web 运行版本，后台围栏仍绑定当前 API。后续无迁移的 full 发布从受保护的 active 记录分别绑定旧 API、旧 Web 和配置 floor，沿主分支提交历史验证三者及新目标。正式前置凭证分别核对两套旧镜像与回退记录，正式后置凭证验证 API 和 Web 均健康运行在新目标。旧全量发布记录继续按原来的同版本基线验证。

首次安装该协议会修改配置 floor 管控的脚本。生产 API 与配置 floor 同版本时，先通过既有的显式 API-only floor re-anchor 安装新协议，锁定实际的旧 Web 镜像并保持服务运行。该步骤成功且 API 回到 OPEN 后，再走 Web-only 发布已有的同一目标版本。两个阶段都使用现有的发布凭证链。

## 迁移、并发、失败和恢复

`production-deployment-state begin` 在 fenced body 内执行；`RUN_MIG` 不再被 shell 无条件改为 false。迁移路径必须已有 controlled-pending-migration CAS receipt 与生产 ledger digest；缺 receipt 在 fence 前报 `FULL_MIGRATION_RECEIPT_REQUIRED:<file>`，有 receipt 的迁移可幂等重放。workflow concurrency、FD9、advisory locks、owner/generation/CAS 共同防并发；第二次 full 以 active API/Web revision 为 participant 基线。

API/Web 任一切换失败、重启/容器身份变化、数据库 session 丢失、main 漂移、证据缺失或回执失配都会保持 FENCED/HOLD，禁止自动 OPEN 或重试。失败不自动恢复 Git、env、数据库、卷或 nginx。若 runtime 仍等于 transaction.previous，使用 `rollback-dead-transaction`；若两服务都已成功且正式 evidence 完整，可使用 `complete-background-open`；否则保留 fence，按 operator controlled rollback 处理。reconcile 对 full 以 `active.active.api/web` 为运行时基线、`configFloorSha` 为 floor 基线。

Compose 错误包含 `stage=compose-up-api`、run-scoped proof 文件名、owner/target/generation mismatch；受保护读取错误保留具体 basename。

## 证据字段与兼容

保留 run/attempt、target/config floor/previous runtime SHA、deployMode、owner、generation、participant boot/container/revision、manifest digest、drain outcome、migration path/source blob/receipt/ledger digest、PRE/POST/startup 文件、API/Web image/container IDs、startedAt/restartCount/health/mount、readiness/Web HTTP、reconcile stage 与最终 outcome。API-only 旧记录（无 `deployMode`）按历史兼容读取；Web-only 不进入 background session；schema-changing rollback 继续 HOLD。

## 验证与启用前置条件

已通过 background session、coordinator、Compose proof、reconcile、mode evidence、deploy workflow targeted contract/fixture 测试（89 项）。覆盖成功、失败、超时、session loss、main drift、连续 full、缺 proof 诊断、双服务 evidence、迁移 receipt gate 和死事务恢复边界。当前未执行真实生产连接或真实 full 生产 Compose；下一窗口必须在隔离 PostgreSQL 18 和等价 bootstrap 中证明 no-criticalFiles full 成功、缺 receipt HOLD、body failure/reconcile、连续 full，并保存 DRAINED/MIGRATION/SUCCESS/OPEN 证据。

## Follow-up release window (2026-11-05)

The merged target `20b964de8` first passed the repository's explicit API floor path during the initial dispatch (`CI/CD — Build & Deploy` run `41920198732`), with `RUN_MIG=false`, API/Web smoke and readiness successful, and `BACKGROUND_DEPLOYMENT=SUCCESS`. A subsequent full dispatch must target a strict descendant SHA so the full binding has a new runtime revision; same-floor reuse remains a deliberate HOLD. The descendant commit below is documentation-only and exists to carry this release-window evidence into the full controlled channel.

The API floor re-anchor for `b06984833` completed in run `41923832069`; the matching Web-only alignment completed in run `41925324799`. The final full release target is the strict descendant created after this pair is aligned.

- Web-only runtime pairing completed in deploy run `41925324799` at `b0698483349bc5e9d6b700134a6dbc361287aaa8`; the next full release must target a descendant SHA.

Final full-release attempt is prepared after API floor re-anchor and Web alignment on `7b907d886`; the target below is its strict descendant and uses `run_migrations=false` because this delta contains no migration paths.

- Production API floor re-anchor run `41930005883` and Web-only alignment run `41931705901` both succeeded at `7b907d8866581602ba1db397de74e6c038663bcc`; the next full target is this documentation descendant.

## Production window closure (2026-11-05)

The real production window completed successfully. The API floor re-anchor to `7b907d8866581602ba1db397de74e6c038663bcc` succeeded in run `41930005883`; Web-only pairing to the same revision succeeded in run `41931705901`. The controlled full release then targeted strict descendant `69f20f64d3cf6fbf9dffd4d1ea8b44ad61ac0932` in run `41933308224`, deploy job `126941534875`.

The full deploy used the explicit `run_migrations=false` policy because the descendant contained no migration paths. Production evidence recorded `PRODUCTION_CONFIG_GUARD=PASS`, `BACKGROUND_MAIN_BINDING=PASS`, `PRODUCTION_COMPOSE=PASS`, `PRODUCTION_MIGRATION_REQUIRED=NO`, API/Web smoke and readiness success, `DEPLOYMENT_STATE=SUCCESS`, and `BACKGROUND_DEPLOYMENT=SUCCESS`. The post-release inspect run `41935786951` confirmed `OPEN`, floor `7b907d886…`, and API/Web active revisions both `69f20f64…`.

The controlled daily-egg read-only verification run `41935401238` returned `VERIFY=GO`: duplicate source groups `0`, overposted grade groups `0`, retired duplicate batches `10`, unbalanced production batches `0`, and legacy FARM_IN rows `54`. The general protected read-only audit completed successfully in run `41935867949` after adding the production checkout safe-directory allowance in `468d9cb47`.

Rollback/recovery evidence is retained: the failed first full attempt `41927010280` made no service switch and was closed by `rollback-dead-transaction` run `41929602631`, followed by `reconcile` run `41930865500` and participant revival run `41931099724`. No production database migration or business-data write was performed in the successful full window.

## Final four-point-consistency release correction (2026-11-05)

After the first successful full window at `69f20f64…`, the post-release documentation/audit commit `15d9d8048e9aad54c34496e06819f4402b887f58` was itself deployed through the same controlled full channel. Final production evidence is run `41936463938`, deploy job `126949187913`: `RUN_MIG=false`, `PRODUCTION_COMPOSE=PASS`, `DEPLOYMENT_STATE=SUCCESS`, and `BACKGROUND_DEPLOYMENT=SUCCESS`.

The final inspect run `41937648721` confirmed `OPEN`, floor `7b907d886…`, and active API/Web revisions both equal to `15d9d8048…`. The final protected daily-egg audit run `41937791714` returned `VERIFY=GO`: duplicate `0`, overpost `0`, retired duplicate batches `10`, unbalanced `0`, legacy FARM_IN rows `54`.

Therefore `69f20f64…` is the previous successful full window; `15d9d8048…` is the final four-point-consistent production runtime and the authoritative release conclusion.
