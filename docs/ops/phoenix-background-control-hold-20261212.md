# Phoenix 生产 BACKGROUND_CONTROL_HOLD 恢复归档

故障于 2026-12-12 核实并恢复。本文时间均为 UTC+8。恢复通过 `Production Background Control Reconciliation` 执行，生产仍运行原发布 `ef504f44149939e81a9d1239e4f749e7e3007a3f`，控制记录归属 `48223118544-1`。 [恢复作业](https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/48977376332) · [生产恢复 SOP](../ops-runbook.md#51-api-控制会话断线后台门禁恢复)

## 故障与根因

12 月 11 日，`/data` 用尽，PostgreSQL 日志反复出现 `No space left on device`。数据库重启后于 22:10 恢复。持续运行的 API 仍持有已失效的旧专用控制会话。12 月 12 日 20:36 的只读诊断确认 API 为 `HOLD`，`poisoned=true`，控制会话为 `connected=false`、`broken=true`。主机公开与私有控制记录均为 `OPEN` 第 222 代，仍与旧 API 启动身份匹配，诊断时无在途发布。

控制会话失效会让该 API 进程拒绝写入类请求。登录 `POST /api/auth/login` 在校验凭据前返回 HTTP 503 和 `BACKGROUND_CONTROL_HOLD`。`GET /api/readiness` 仍可返回 HTTP 200。 [会话失效处理](../../apps/api/src/modules/background-control/background-task.service.ts#L30-L32) · [HTTP 门禁](../../apps/api/src/modules/background-control/background-http.interceptor.ts#L9-L18)

## 恢复与验收

| 时间 | 结果 |
| --- | --- |
| 执行前 | 持锁预检通过。核对正式 `SUCCESS` 回执、当前容器和回退镜像，生产任务计数为 0，无在途发布。 |
| 21:03:09 | 在生产发布互斥锁和 PostgreSQL 控制 advisory locks 保护下重启原 API 容器，镜像 ID 保持一致。 |
| 21:03:12 | 新 API 实例建立专用控制会话。会话身份与实际 PostgreSQL 后端对应。 |
| 21:03:18 | 以原归属和原授权集合把新实例绑定到 `OPEN` 第 223 代，确认新实例已观测该代。 |
| 21:03:24 | 公网 API readiness 为 HTTP 200，登录 POST 通过背景门禁并到达凭据校验。 |
| 21:05:07 | 请求人使用原账号实际登录成功。 |

API 启动身份从 `7854e96b-53c4-4f15-aec6-116b0e65e883` 更新为 `c7fc6d91-988b-4502-bb02-456509f45d90`。恢复后 `poisoned=false`、`connected=true`、`broken=false`，登录页和 API readiness 的公网独立检查均返回 HTTP 200。PostgreSQL 和 Web 的容器 ID、镜像及启动时间与恢复前一致，API 容器 ID 和镜像也与恢复前一致。 [持锁预检](https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/48977199948) · [恢复作业与验收](https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/48977376332) · [受控入口实现](https://github.com/ivanzhao299/phoenix-erp-v3/pull/707)

## 回退核验

正式回退依据为 `deploy-48223118544-1.json`。上一版通过 floor 与迁移兼容性检查，当前发布的记录中迁移路径数为 0。以下镜像均按 `ghcr.io/ivanzhao299/phoenix-erp-v3/<包>@<完整 ID>` 解析到对应的原完整 ID。

| 版本 | 包 | 完整镜像 ID |
| --- | --- | --- |
| 当前 | api | `sha256:f1e99680ff4117300b335dd2977dde17c618767afb6172d79be951b77ba65500` |
| 当前 | web | `sha256:ec66f6ff194848b35fd1bee734997d3af96ef0a0e7435dc39f32c77a83c73efc` |
| 上一版 | api | `sha256:8c61e12c10b60cf1e8c76be0b9b62bee9f1d5182fdaf047a05f10598eccf10ab` |
| 上一版 | web | `sha256:35d0ca226e262908b3b014aac8e46b83e1337df68a189b750c901fa046db24ec` |

恢复后的只读复核确认，4 枚受保护镜像和 6 枚迁移门禁镜像仍在库。原回退回执继续留存，迁移门禁继续适用。 [受保护镜像及迁移门禁清单](./phoenix-retired-image-cleanup-archive-20261212.md#最终回退核验)
