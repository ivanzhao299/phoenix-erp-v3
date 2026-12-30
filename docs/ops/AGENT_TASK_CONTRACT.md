# Agent Task Contract

当前多会话工作以 [DevSecOps 工作流](DEVSECOPS_WORKFLOW.md) 和[契约模板](templates/devsecops/README.md)补充本契约。复用既有 task_id，绑定 generation、候选摘要、执行回执、独立技术验收、侧边复审和用户决定。自然语言原文仅在必要且可脱敏时保留，来源指针须可核实。旧表单保留用于历史追溯，旧授权字段不扩大当前许可。

> Purpose: every Agent task must be executable, reviewable, and reversible. Fill this contract before BUILD or VERIFY work starts.

## Task Header

| Field | Value |
| --- | --- |
| 任务编号 |  |
| 任务来源 | Intake / Requirement / Incident / Release Candidate |
| 当前模式 |  |
| Assigned Agent |  |
| Branch |  |
| Risk level | Low / Medium / High / Critical |
| 任务目标 |  |

## Inputs

| Input file or source | Purpose |
| --- | --- |
|  |  |

## Scope Contract

| Field | Value |
| --- | --- |
| 允许改动范围 |  |
| 禁止改动范围 |  |
| Frozen items nearby |  |
| 是否触碰冻结项 | No |
| 是否阻断上线 | Yes/No |

## Expected Output

| Output | Required evidence |
| --- | --- |
| Code or docs changes | File list and summary |
| Verification result | Commands and outcomes |
| Risk assessment | PASS / PASS WITH CI CONDITIONS / HOLD / ROLLBACK |
| Open blockers | Owner and next action |

## Verification

| 验收命令 | Required | Result |
| --- | --- | --- |
|  | Yes/No |  |

## 验收标准 / Acceptance Standards

| Area | Standard |
| --- | --- |
| Functional |  |
| Security |  |
| Data |  |
| UI/UAT |  |
| Deployment |  |
| Rollback |  |

## Rollback

| Field | Value |
| --- | --- |
| Rollback method | Revert commit / disable flag / redeploy previous image / data restore plan |
| Rollback owner |  |
| Rollback validation |  |

## PR 要求 / PR Requirements

| Field | Value |
| --- | --- |
| PR title |  |
| PR template completed | Yes/No |
| Required reviewers |  |
| Required CI checks |  |
| Merge restriction | No direct main merge |

## 自然语言自动生成任务合同 / Natural Language Generated Contract

Use this format when Codex-Orchestrator converts a plain-language request into an Agent task.

| Field | Value |
| --- | --- |
| Request ID |  |
| Source natural language |  |
| Structured requirement |  |
| Risk level | L0 / L1 / L2 / L3 / L4 / L5 |
| Assigned Agent |  |
| Allowed files |  |
| Forbidden files |  |
| Required checks |  |
| Acceptance criteria |  |
| Rollback plan |  |
| Human approval required | Yes/No |
| Auto-code allowed | Yes/No |
| Output file |  |
| PR rule | Draft PR / Ready PR / No PR / Report only |

### Generation Rules

1. Preserve the user wording exactly in `Source natural language`.
2. `Structured requirement` must include in-scope and out-of-scope work.
3. If risk is L3 or higher, mark `Human approval required` as `Yes` unless the task is read-only/docs-only.
4. If risk is L4 or L5, mark `Auto-code allowed` as `No` by default.
5. `Forbidden files` must include frozen areas from the current user instruction.
6. `Required checks` must be measurable commands, reports, screenshots, logs, or review evidence.
7. `Rollback plan` must be meaningful even for docs-only work, usually revert commit.
8. `PR rule` must forbid direct main merge unless explicitly approved.

## 最终结论格式 / Final Conclusion Format

```text
Agent:
Task ID:
Mode:
Risk:
Files changed:
Verification:
Frozen items touched: No
Migration added: No
Schema/entity changed: No
Release blocker: Yes/No
Conclusion: PASS / PASS WITH CI CONDITIONS / HOLD / ROLLBACK
Notes:
```
