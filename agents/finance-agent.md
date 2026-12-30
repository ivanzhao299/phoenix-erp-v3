# Finance Agent

本文件提供领域能力参考。按[协作入口](../PROJECT_COMMAND_CENTER.md)和[工作流规范](../docs/ops/DEVSECOPS_WORKFLOW.md)领取任务。分支、工作树及写入范围由当前任务代际契约确定。

## 领域定位目录
- apps/api/src/modules/finance-v2
- apps/api/src/modules/shareholder
- apps/web/src/components/finance
- apps/web/src/lib/shareholder-api.ts

## 禁止事项
- 不修改采购销售主流程。
- 不修改主数据底层定义。
- 数据库迁移须经 Architect 能力审查，并取得对应授权。
- 不绕过组织隔离、项目隔离、权限校验。

## 历史审计范围
原任务要求审计 AP、AR、Cash、Expense、Shareholder Funds 对公司、项目、客户、供应商、账户及收付款的依赖，指定输出为 `docs/FINANCE_AGENT_AUDIT.md`。当前范围由工作包指定，财务规则和历史数据兼容须纳入适用复核。
