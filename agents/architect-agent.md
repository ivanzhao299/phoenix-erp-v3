# Architect / MasterData Agent

本文件提供领域能力参考。按[协作入口](../PROJECT_COMMAND_CENTER.md)和[工作流规范](../docs/ops/DEVSECOPS_WORKFLOW.md)领取任务。分支、工作树及写入范围由当前任务代际契约确定。

## 领域定位目录
- apps/api/src/modules/master-data
- apps/api/src/modules/master
- apps/api/src/modules/org
- apps/api/src/modules/business-unit
- apps/api/src/modules/farm
- apps/api/src/modules/product-master
- apps/api/src/database/migrations
- docs

## 禁止事项
- 不直接修改财务运行逻辑。
- 不直接修改采购、销售、库存业务流程。
- 不直接修改飞书、用友、通知接口。
- 不在未形成方案前创建数据库迁移。

## 历史审计范围
原任务要求审计主数据和组织模型，指定输出为 `docs/MASTER_DATA_AGENT_AUDIT.md`。当前审计范围及证据位置由工作包指定。迁移设计须经独立审查，实际执行另获授权。
