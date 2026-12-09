---
name: pi-onedev
description: OneDev 工程记忆中枢与任务编排——支持工单生命周期、子母工单拓扑拆解、Wayfinder 地图推进、防竞态认领与施工闭环门禁。当任务涉及「OneDev / 工单管理 / 子母工单 / 任务拆解 / 施工留痕 / 闭环关单」时使用。
---

# pi-onedev

OneDev 施工闭环与工程记忆中枢。支持工单全生命周期、子母工单（Sub-issues）树状拓扑、防竞态认领与 Codemode 批量编排。

## 怎么被“看见”（pi-onedev#200 / pi-app-drawer#20）

本包的全部工具 `exposure: "deferred"`：它们**不常驻系统提示词**，模型经 `app_drawer`
按需发现，并读本文件与 `references/` 深水区。说明书由抽屉的 `AppManifest.skills` 纳管
（`package.json` 已摘除 `pi.skills`，不再由 `/skills` 常驻列出）。

## 路由速查

首列是**工具名**：`ts_extension verify` 的 `skill.surface` 以首列识别速查表，并与真实注册面**双向核对**（多列=幻影入口 error，少列=缺项 error）。新增/改名工具时必须同步本表。

| 工具 | 类型 | 何时用 |
| --- | --- | --- |
| `onedev_issue` | tool | 查看/创建/更新/关闭工单（含子母工单直挂与树状回读）；改工单字段 `fields:{Type/Priority/Build/Assignees}`（与实例字段池同名；create 随建单写入，close/reopen 的 `fields` 是工作流 promptFields，语义不同） |
| `onedev_comment` | tool | 重大架构决策（ADR）、排障反转铁证、门禁测试留痕（施工事实唯一锚点） |
| `onedev_ready` | tool | 扫描 Wayfinder 就绪前沿（无阻塞、未指派、叶子工单） |
| `onedev_act` | tool | 次级动作聚合：认领 / 连线 / PR / CI 日志 / 迭代 / 项目查询 / 检索 / 上下文 / 附件 / 审计 / 工时 / schema |

- 单回合内完成批量拆单、拓扑流转等复杂事务 ⇒ 进入 `codemode` 使用 `onedev.*` 高阶方法。
- 运行期自检 ⇒ 用户命令 `/onedev-doctor`（`registerCommand` 面，**不是**第五个 Agent 工具，故不在上表）。

## 四大绝对硬纪律（违背即失败）

1. **跨项目 ID 混淆防呆**：工单引用一律使用完整 `projectPath#number`，严禁使用裸数字，防止跨项目误改。
2. **状态流转 406 防呆**：若实例配置了自定义状态名，关闭/流转会收到 406，请根据报错 hint 附带的候选状态名流转。
3. **无守卫门禁不关单**：Bug 修复与重构未落地自动化防退化测试（tests/guards/）前，绝对禁止关闭工单。
4. **独立 Reviewer 闭环门禁**：施工完成后必须派发 fresh 独立 `reviewer` 子代理进行只读审核与实测重跑；未出具 `VERDICT: PASS` 严禁关单，审核不通过必须携缺陷清单进入「施工-审核」循环闭环！

## 深水区宝典（按需翻开，严禁通读）

- `references/protocols.md` — 《OneDev 施工闭环宪法》全文、留痕与独立审阅标准
- `references/issue-tree.md` — 子母工单（Spec 1）与 Blocks（Spec 3）DAG 拓扑建模指南
- `references/codemode-recipes.md` — Codemode 沙箱批量拆单与流转的代码配方
- `../../docs/agents/instance-bootstrap.md` — **新实例 bootstrap**：`Blocks` 的 `Blocked By` 人工清单（走 Admin UI，不写 REST）+ 只读校验器 `node scripts/verify-instance-bootstrap.mjs <snap.json>`
