# 实例 bootstrap：`Blocks` 的 `Blocked By` 名（pi-onedev#113 / #155）

> **适用**：新实例 / 重置过 issue settings 的实例。走完本文 = `#97`（Blocks opposite 名）的验收轴
> 全部复现，且 `reconciled` 仍为 `true`。
> **产物性质**：写侧只有**人工 Admin UI 清单**（本文），机器侧只有**只读校验**
> （[`scripts/verify-instance-bootstrap.mjs`](../../scripts/verify-instance-bootstrap.mjs)）。
> 这个不对称是刻意的，见 §1。
>
> **pi-onedev#155 — 自定义字段已整体退役**：`wayfinder:*` 复合枚举字段不再 provision、
> 不再被代码读取（角色/地图语义 100% 落在 `Type` 里）。本文因此只剩 link 侧。
> 「字段不得被重新引入」由 `test/guards/tags-retirement.guard.test.ts` 机器化钉死。

## 0. TL;DR

| # | 去哪 | 干什么 | 判据 |
| --- | --- | --- | --- |
| 1 | `~administration/settings/issue-links` | `Blocks` 勾 `Asymmetric` → `Name On the Other Side` = `Blocked By`，两侧 `Multiple` 都 true | §2 + 校验 `B1/B1a` |
| 2 | 实例任意页的 DevTools 控制台 | 跑 §3 的取快照片段 → `node scripts/verify-instance-bootstrap.mjs snap.json` | `BOOTSTRAP: PASS (3/3)`、exit 0 |
| 3 | 全程 | **不得**出现黄条 `Issue workflow changed, reconciliation needs to be performed` | 校验 `C1` |

## 1. 为什么没有「自动 provision 脚本」（别做反功）

`#85` 实测 + 源码复核（本地 HEAD = 16.7.3 同构）：

- `POST /~api/settings/issue` **无条件** `setReconciled(false)` —— `SettingResource.java:314`，
  即使 payload 原样回灌也一样。
- 复原通道**只有 UI**：`WorkflowReconcilePanel.java:359` 是唯一一处 `setReconciled(true)`，
  由 Wicket ajax 级联驱动，**无 REST 等价端点**。
- UI 侧只在**破坏性变更**时置 false：改名 `FieldEditPanel.java:103`、删选项值 `:112`、
  删字段 `IssueFieldListPage.java:156`。**新增字段 / 新增选项 / 给 link 补 opposite 名都不置。**

⇒ 一份「走 REST 的重建脚本」会把实例钉在 `reconciled=false`，然后仍要人点一次 UI：
**比人工清单更差**（多一步 + 多一个失败面）。故本票交付「人工路径 + 只读校验」，
写侧刻意不脚本化（对应地图 Out of scope：*settings 写侧插件化*）。

> ⚠️ **`scripts/setup-blocks.mjs` 是 `#97` 之前的遗留物，不要跑**：它先打一个已不存在的
> REST 端点（16.x 上 404），再直写实例库的 `o_linkspec`，且 `o_opposite` 写的是 `NULL`
> ——即**对称** Blocks。跑它等于把 `#97` 打回原形（`Blocked By` 不存在、方向被 DSL 抹平）。
> Blocks 一律按 §2 在 Admin UI 配。

## 2. 步骤 —— `Blocks` 的 opposite 名

> 前置：以**全局管理员**登录（`~administration/**` 与 `GET /~api/settings/issue` 都要求管理员）。

| 步骤 | 动作 | 说明 |
| --- | --- | --- |
| B1 | 打开 `https://<host>/~administration/settings/issue-links` | 全局 admin 面，**不带项目前缀**。表头：`Name` / `Name On the Other Side`。 |
| B2 | 点 `Blocks` 行（名字本身是链接） | 弹 `LinkSpecEditPanel`。 |
| B3 | **勾** `Asymmetric` | 勾上后才出现 `Name On the Other Side` / `Multiple On the Other Side` / `Linkable Issues On the Other Side` 三个字段（`LinkSpec.getOpposite()` 是嵌套 bean）。 |
| B4 | `Name On the Other Side` = `Blocked By` | 两名字不得相同（保存会报 `Name and name on the other side should be different`），也不得与既有 link 名冲突。 |
| B5 | `Multiple` = true；`Multiple On the Other Side` = true | 一张票可阻塞多个；也可被多个阻塞。 |
| B6 | `Save` | 列表该行应变为 `Blocks \| Blocked By`。 |

期望表格（本实例实测 `innerText`；守卫逐项对拍）：

```text
 | Sub Issues | Parent Issue |
 | Related | Related |
 | Blocks | Blocked By |
```

### 否定项（`#97` 裁定，机器化）

- **`Related` 不要补 opposite 名**：`Related` 是**对称语义**，补 opposite 会让 UI 与查询都暗示一个
  不存在的方向性 = 伪造语义。保持 `Related | Related`。
  机器判据：link 名**恰好 5 项**（补了会变 6 项 ⇒ 校验 `B1` / `B1a` 必红）。

## 3. 收尾校验（只读，2 条 GET）

### 3.1 取快照

在实例**任意页面**（同源）的 DevTools 控制台粘贴执行 —— 用的是页面自己的会话，
**不要**去取 token、**不要**手拼 curl：

```js
(async () => {
	const get = (p) => fetch(p, { credentials: "same-origin" }).then((r) => r.json());
	const [links, setting] = await Promise.all([
		get("/~api/tod/get-valid-issue-links"),
		get("/~api/settings/issue"),
	]);
	const snapshot = { links, setting: { reconciled: setting.reconciled } };
	copy(JSON.stringify(snapshot, null, "\t")); // 已进剪贴板，粘到 snap.json
	return snapshot;
})();
```

### 3.2 跑校验器

```bash
node scripts/verify-instance-bootstrap.mjs snap.json     # 或 cat snap.json | node scripts/verify-instance-bootstrap.mjs -
```

3 条轴（`B1 B1a C1`），无写请求 ⇒ **幂等**：连跑两次输出逐字相同。实测输出（本实例，2026-10-26）：

```text
PASS B1 get-valid-issue-links 恰好 5 项 —— ["Sub Issues","Parent Issue","Related","Blocks","Blocked By"]
PASS B1a 名字集合精确相等（含 Blocked By；Related 不得多出 opposite） —— ["Sub Issues","Parent Issue","Related","Blocks","Blocked By"]
PASS C1 settings/issue.reconciled=true（未被打脏） —— true
BOOTSTRAP: PASS (3/3)
```

`echo $?` → `0`。

### 3.3 两条端点的原始形状（不跑脚本时的肉眼核对）

`GET /~api/tod/get-valid-issue-links`：

```json
["Sub Issues", "Parent Issue", "Related", "Blocks", "Blocked By"]
```

`GET /~api/settings/issue` 的顶层 `reconciled` 必须为 `true`（全文顶层键：`stateSpecs /
transitionSpecs / fieldSpecs / boardSpecs / timeTrackingSetting / listFields / listLinks /
namedQueries / issueTemplates / commitMessageFixSetting / externalIssueTransformers / reconciled`）。

## 4. 打脏了怎么复原（`reconciled=false`）

- **症状**：所有 admin issue 页面、项目 issue 列表、新建票页顶部出现黄条
  `Issue workflow changed, reconciliation needs to be performed to make data consistent.
  You may do this after making all necessary changes`（`WorkflowChangeAlertPanel.html`，
  由 `onConfigure` 的 `!isReconciled()` 决定显隐）。
  影响面：**只影响 Web UI** 的内联字段编辑（`FieldValuesPanel`），**不影响** REST `POST /issues/{id}/fields`；
  但它是全实例级状态。
- **复原**：点该黄条里的 `reconciliation` 链接 → 级联跑完 → 横幅消失、`C1` 回绿
  （唯一 `setReconciled(true)` 通道，`WorkflowReconcilePanel.java:359`；**无 REST 等价端点**）。
- **触发来源**：走 REST 写 settings、或 UI 上改名/删选项值/删字段。本清单全程只做「加」，不会触发。

## 5. 幂等性（第二次跑同一实例）

| 面 | 判据 |
| --- | --- |
| 只读校验器 | 天然幂等：无写请求，两次跑输出逐字相同（实测两遍 `BOOTSTRAP: PASS (3/3)`）。 |
| 步骤（Blocks） | `B1/B1a` 绿 ⇒ 什么也不点。若 `Blocked By` 缺失（对称 Blocks）⇒ `Edit` 勾 `Asymmetric` + 填名即可；补名**不会**置 `reconciled=false`（`LinkSpecEditPanel` 无 `setReconciled` 调用）。 |
| 判定总则 | 「已存在则跳过 + 只读校验证明它已正确」，而不是「脚本去重」。 |

## 6. 不覆盖（声明）

- 不改服务端、不 provision 任何自定义字段（`pi-onedev#155` 起字段侧只剩 `Type` 等 stock 项，
  不属本文）、不写 `o_linkspec`（DB 直写出界）。
- 不覆盖非 issue 域的 admin 配置（OIDC / 邮件 / Agent / Groovy 等）。
- 本文件的写侧**没有任何自动化**：唯一的机器产物是只读校验器，及其守卫
  `test/guards/instance-bootstrap.guard.test.ts`（本文件的 link 名表与之一一钉死，漏 `Blocked By` 即红）。
- 「退役字段不得回来」不在本文范围，由 `test/guards/tags-retirement.guard.test.ts` 全域扫描钉死。
