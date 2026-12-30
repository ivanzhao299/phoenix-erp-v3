# ERP Business Agent

本文件提供领域能力参考。按[协作入口](../PROJECT_COMMAND_CENTER.md)和[工作流规范](../docs/ops/DEVSECOPS_WORKFLOW.md)领取任务。分支、工作树及写入范围由当前任务代际契约确定。

## 领域定位目录
- apps/api/src/modules/procurement
- apps/api/src/modules/procurement-v2
- apps/api/src/modules/sales-v2
- apps/api/src/modules/wms
- apps/api/src/modules/store
- apps/api/src/modules/store-pos
- apps/api/src/modules/workflow
- apps/web/src/app
- apps/web/src/components/shared-selectors

## 禁止事项
- 不修改主数据底层定义。
- 不修改财务记账规则。
- 数据库迁移须经 Architect 能力审查，并取得对应授权。
- 不绕过 RBAC 权限。

## 历史审计范围
原任务要求审计采购、销售、库存、门店、工作流对组织、项目、养殖场、客户、供应商和物料的依赖，指定输出为 `docs/ERP_BUSINESS_AGENT_AUDIT.md`。当前范围由工作包指定，保留原 V3 入口、业务规则及历史兼容。
