# Phoenix 生产旧镜像清理归档

执行日期为 2026-12-12，本文时间均为 UTC+8。专项编号为 `2026-12-12-phoenix-history-8`。

正式作业从 `30e461db609a85feed18d4eff14f1da8570308b1` 执行，分三批按完整镜像 ID 运行 `docker image rm --no-prune`，共删除 8 枚旧镜像。生产拉取 0 枚。

`/data` 可用空间从 17,409,892,352 增至 19,888,144,384 字节，实测释放 **2,478,252,032 字节（2.31 GiB）**，使用率从 83% 降至 81%。

## 逐批测量

| 批次 | 批前采样 | 批后采样 | 删除枚数 | 批前可用字节 | 批后可用字节 | 实际释放字节 | 批后使用率 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 13:45:22 | 13:45:28 | 1 | 17,409,892,352 | 17,764,061,184 | 354,168,832 | 83% |
| 2 | 13:45:32 | 13:45:40 | 3 | 17,764,061,184 | 18,472,411,136 | 708,349,952 | 82% |
| 3 | 13:45:43 | 13:45:53 | 4 | 18,472,411,136 | 19,888,144,384 | 1,415,733,248 | 81% |

全部批次均在持有同一把独占 `mutation.lock` 时执行。每批开工前核对运行中和已退出容器、在途发布、当前镜像保护和历史回退引用。待删除镜像的容器引用为 0，未发现未完成发布或新增保护。
每批结束后复核 10 枚保留镜像和服务健康。控制记录检查覆盖 866 条记录，活动记录 SHA-256 为 `68086a9f71f571debec98a53b7f6f94cf06db80d574d9ce73f2ed368ed4eb085`。

下表的镜像仓库前缀为 `ghcr.io/ivanzhao299/phoenix-erp-v3`。每枚镜像的 RepoDigest 可写成 `<仓库前缀>/<包>@<完整 ID>`。

| 批次 | 包 | 已删除完整镜像 ID |
| --- | --- | --- |
| 1 | web | `sha256:657afe4c979200453ea376d506b4658bd53d42c6b870ee54b966de586740d05c` |
| 2 | api | `sha256:ad7533b8b5825340c31611f71df0c9fe78bb233ab948cb12a6215c5691827aba` |
| 2 | web | `sha256:a8371ecc1c4db825821aeadafa8859897b5e3b3e3d574bbf86cfe7e300133cfb` |
| 2 | web | `sha256:2bbbba3fb24fffa10c28a78127f02e73bb1b16fc6238eb66ae0a7d2900584f48` |
| 3 | web | `sha256:eb40fd5ef8737d26f5482f55dfede845eb0ab7df59410d119ac7b4f2559017ae` |
| 3 | web | `sha256:820d7009294106dcb87d622d9f19340925f47a8892da55f48b05cff20f0c46a1` |
| 3 | web | `sha256:49e0c330e36fb1e9025cc50c1a7404c2526e3626ce4a5ce099464e1db8d1bb6b` |
| 3 | web | `sha256:d0822f255dddad5633d22c020218202f999b622df67e7000faef08d9d70c101f` |

## 最终回退核验

13:46:10 独立只读复核确认，8 枚已删除镜像均已离开本机，4 枚发布保护镜像和 6 枚迁移门禁镜像仍可按 RepoDigest 解析为原完整镜像 ID。PostgreSQL、API 和 Web 容器均为 `running/healthy`，容器 ID 和重启计数与清理前一致，API readiness 返回 HTTP 200。

原发布和回退回执继续保留。隔离环境中的 GHCR 恢复验证此前已通过，回退到迁移门禁镜像仍受既有门禁控制。

| 保留原因 | 包 | 完整镜像 ID | 摘要核对 |
| --- | --- | --- | --- |
| 发布保护 | web | `sha256:35d0ca226e262908b3b014aac8e46b83e1337df68a189b750c901fa046db24ec` | 解析为原完整 ID |
| 发布保护 | api | `sha256:8c61e12c10b60cf1e8c76be0b9b62bee9f1d5182fdaf047a05f10598eccf10ab` | 解析为原完整 ID |
| 发布保护（当前运行） | web | `sha256:ec66f6ff194848b35fd1bee734997d3af96ef0a0e7435dc39f32c77a83c73efc` | 解析为原完整 ID |
| 发布保护（当前运行） | api | `sha256:f1e99680ff4117300b335dd2977dde17c618767afb6172d79be951b77ba65500` | 解析为原完整 ID |
| 迁移门禁 | api | `sha256:06a03d0399d0abb48c42c70e61d5f092872ec6255546e1b8f797a8efeb7fb55e` | 解析为原完整 ID |
| 迁移门禁 | api | `sha256:3ce06aef7e7a5fc7aad8eb79f5164a20e9a54592586e843ca9afad0c404dc2a0` | 解析为原完整 ID |
| 迁移门禁 | api | `sha256:5a17c1e824e863e833377d59030e6724cce9018db400fc3c92f3e75bf1765c93` | 解析为原完整 ID |
| 迁移门禁 | api | `sha256:a930e290dec18bad0c771a8eb7e33351ff84f6fc664cd931345ab2070d20008a` | 解析为原完整 ID |
| 迁移门禁 | api | `sha256:df855048cc348a8508237dd7f80a9d2363b4b6161acb2a957fc266ef4f72368a` | 解析为原完整 ID |
| 迁移门禁 | api | `sha256:fb3502fa418bd47540efcdb1302a74cada28ffa186f97ae10c58eb0a5ad09448` | 解析为原完整 ID |

## 一次性作业停用

一次性清理作业已在 GitHub Actions 手动停用，状态为 `disabled_manually`。受控预拉取入口仍为 `active`。
[一次性清理作业](https://github.com/ivanzhao299/phoenix-erp-v3/actions/workflows/production-retired-image-cleanup-20261212.yml) · [受控预拉取入口](https://github.com/ivanzhao299/phoenix-erp-v3/actions/workflows/production-historical-image-preload.yml)

执行工件的归档 SHA-256 为 `363e64b7be89f8c2c4d8e72df5c61c25cf703661d14715cf651ae83d07aec9f3`。
[清理执行](https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/48937839896) · [执行工件](https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/48937839896/artifacts/16600323314) · [回退记录取证](https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/48936920540) · [持锁预检](https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/48937783858) · [GHCR 恢复验证](https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/48925907042) · [一次性作业的 PR](https://github.com/ivanzhao299/phoenix-erp-v3/pull/704)
