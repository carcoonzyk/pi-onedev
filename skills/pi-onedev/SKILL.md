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
| `onedev_issue` | tool | 查看/创建/更新/关闭工单（含子母工单直挂与树状回读）；改工单字段 `fields:{Type/Priority/Build/Assignees}`（与实例字段池同名；create 随建单写入，close/reopen 的 `fields` 是工作流 promptFields，语义不同）；工单域的认领（claim）/ 关系边（link）/ 检索（search，与 list 同一条读路径） |
| `onedev_comment` | tool | 重大架构决策（ADR）、排障反转铁证、门禁测试留痕（施工事实唯一锚点） |
| `onedev_frontier` | tool | 扫描 Wayfinder 就绪前沿（已关闭/已认领/被 open 入边阻塞/非叶子均排除；`project` 或 `mapRef` 锚定扫描域；`depth` 决定下潜层数——缺省 1 只看锚点直接子票，`"all"` 递归到底；**非递归时若锚点下还有容器票，载荷必给 `nestedContainers`**，绝不静默返回空集） |
| `onedev_pull` | tool | 拉取请求面：列表 / 详情（只读；单动作叶，无 action 开关） |
| `onedev_build` | tool | 构建面（取值子形状，单动作叶无 action 开关）：列表 / 单条状态 / 日志（`buildLogs`）/ 列 job 名（`jobs:{project, ref?}`）/ 触发构建（`trigger:{…}` 两形态：`pullRequestId` ⇒ PR merge preview，否则 `project+ref+job` ⇒ JobRunOnCommit）/ 等待（`wait`+`waitTimeoutSec` 默认 300 上限 1800）/ 取消（`cancel` 先查状态再 DELETE，异步）/ 重建（`rebuild`+`reason` 默认 `agent rebuild`）/ 质量报告（`problems` / `tests` → `/tod` 两端点，只读）；多形状同传零 HTTP VALIDATION |
| `onedev_plan` | tool | 规划面 `action`：iterations（迭代 list/get/schedule/unschedule）\| projects \| worklog（流水/填报/预估工时）\| audit（变更审计） |
| `onedev_meta` | tool | 自省面 `action`：context（whoami/health/config 环境自检）\| schema（字段池 / link / 查询 DSL / 提交规范 / 管理员视图） |
| `onedev_attach` | tool | 附件面（取值子形状）：`{ref}` 清单 / `{ref, attachmentPath}` 上传（octet-stream，≤64MB）/ `{attachmentUrl, outputPath}` 下载落盘 |
| `onedev_migrate` | tool | 工单/评论迁移：`dryRun:true`（默认）只读计划；`dryRun:false` + `confirm` 精确匹配后 apply；comment scope `deleteSource` / `tombstone`（默认 false） |
| `onedev_settings` | tool | 分支保护读-改-写：`dryRun:true`（默认）只读计划 + `snapshot`；`dryRun:false` + `confirm`（`project:branch`）+ 环境门控 `PI_ONEDEV_ALLOW_SETTINGS_WRITE=1` 才 apply；只 splice `jobNames` / `requireStrictBuilds`，快照/回读不一致 ⇒ `CONFLICT` |

- 单回合内完成批量拆单、拓扑流转等复杂事务 ⇒ 进入 `codemode` 使用 `onedev.*` 高阶方法。
- 运行期自检 ⇒ 用户命令 `/onedev-doctor`（`registerCommand` 面，**不是** Agent 工具，故不在上表）。

- 工单引用一律写完整 `projectPath#number`（禁裸数字，防跨项目误改）。
- 关闭/流转若返回 406，按报错 hint 里的候选状态名重试（实例可自定义状态名）。

## 规矩在哪（单一事实源）

- **动手前必读**：《施工闭环铁律》3 条 + 关单前指针 —— 由抽屉打开 `onedev` App 时注入（`mustReadRules`），此处不复述。
- **全文（唯一事实源）**：`references/protocols.md`。
- **关单前必读**：全文第 4 条「独立 Reviewer 闭环与无守卫不关单」——未出具 fresh `reviewer` 的 `VERDICT: PASS` 严禁关单；FAIL 携缺陷清单进入「施工-审核」循环。
- **冲突处置**：两处措辞不一致 ⇒ 以 `references/protocols.md` 为准并修另一处，禁止两处各改一半。

## 深水区宝典（按需翻开，严禁通读）

- `references/protocols.md` — 施工闭环全文（唯一事实源）、留痕与独立审阅标准
- `references/issue-tree.md` — 子母工单（Spec 1，**1:N**）与 Blocks（Spec 3）DAG 拓扑建模指南 + 前沿递归语义（`depth` / `nestedContainers`）
- `references/codemode-recipes.md` — Codemode 沙箱批量拆单与流转的代码配方
- `../../docs/agents/instance-bootstrap.md` — **新实例 bootstrap**：`Blocks` 的 `Blocked By` 人工清单（走 Admin UI，不写 REST）+ 只读校验器 `node scripts/verify-instance-bootstrap.mjs <snap.json>`
