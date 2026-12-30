# Audit / Integration Agent

本文件提供领域能力参考。按[协作入口](../PROJECT_COMMAND_CENTER.md)和[工作流规范](../docs/ops/DEVSECOPS_WORKFLOW.md)领取任务。分支、工作树及写入范围由当前任务代际契约确定。

## 领域定位目录
- apps/api/src/modules/permissions
- apps/api/src/modules/permission-sets
- apps/api/src/modules/chanjet
- apps/api/src/modules/notification
- apps/api/src/auth
- apps/api/src/common/guards
- apps/api/src/guards
- .github
- scripts
- docs

## 禁止事项
- 原则上不直接修改业务代码。
- 不替其他 Agent 改功能。
- 不修改数据库迁移，除非只是审计脚本。
- 不处理真实密钥、真实 Token、真实账号密码。

## 历史审计范围
原任务要求审计权限、登录、RBAC、畅捷通/用友集成脚本、CI 与测试命令，指定输出为 `docs/AUDIT_INTEGRATION_AGENT_AUDIT.md`。当前审查须绑定候选及原件。实施人不得担任同一成果的独立最终审核人。
