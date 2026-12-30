# DevSecOps 契约模板

版本 V1.0-rc.2。权威规范为 [DevSecOps 工作流](../../DEVSECOPS_WORKFLOW.md)，沿用现有 maintenance task-id、资源登记与私有 archiveDir。模板记录逻辑契约，不启用自动审批或创建新的任务系统。

| 记录 | 模板 |
| --- | --- |
| 派发前范围与验收 | [工作包](work-package.md) |
| 实际执行结果 | [执行回执](execution-receipt.md) |
| 独立核验 | [独立复审](independent-review.md) |
| 真实用户决定 | [用户决定](user-decision.md) |
| 分项验收 | [验收矩阵](acceptance-matrix.md) |
| 换轮与恢复 | [交接快照](handoff.md) |

低风险任务可在一页合并记录，保留各模板核心字段和独立责任。复杂任务按记录分别保存并用 task_id、generation、receipt_id 等互相引用。字段不适用时写明原因，尚未执行时写未验证。资源状态、交付验收结果、授权状态分别记录。记录原始退出码，失败和取消原件保留；更正使用追加或新版本。记录只存必要脱敏信息，原件放既有私有归档。凭据不得提交 Git，生产数据、原始截图和 Excel 原件默认不提交。私有仓库不扩大授权范围。摘要用于核对内容，实际身份、独立性和用户批准须核实来源。

[M-D 示例](example-md.md) 仅抽象方案中的历史事实，[低风险示例](example-small-fix.md) 为虚构填写演示。二者均不代表实际审批或验收。
