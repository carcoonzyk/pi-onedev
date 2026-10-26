# 实例 bootstrap：`Tags` 字段 + `Blocks` 的 `Blocked By` 名（pi-onedev#113）

> **适用**：新实例 / 重置过 issue settings 的实例。走完本文 = `#89`（Tags 多值 ChoiceField）与
> `#97`（Blocks opposite 名）的验收轴全部复现，且 `reconciled` 仍为 `true`。
> **产物性质**：写侧只有**人工 Admin UI 清单**（本文），机器侧只有**只读校验**
> （[`scripts/verify-instance-bootstrap.mjs`](../../scripts/verify-instance-bootstrap.mjs)）。
> 这个不对称是刻意的，见 §1。

## 0. TL;DR

| # | 去哪 | 干什么 | 判据 |
| --- | --- | --- | --- |
| 1 | `~administration/settings/issue-fields` | 加一个 `Enumeration` 字段 `Tags`：勾 `Allow Multiple`、取消 `Include When Issue is Opened`、5 组 (Value, Color) | §2 + 校验 `A1/A2*` |
| 2 | `~administration/settings/issue-links` | `Blocks` 勾 `Asymmetric` → `Name On the Other Side` = `Blocked By`，两侧 `Multiple` 都 true | §3 + 校验 `B1/B1a` |
| 3 | 实例任意页的 DevTools 控制台 | 跑 §4 的取快照片段 → `node scripts/verify-instance-bootstrap.mjs snap.json` | `BOOTSTRAP: PASS (14/14)`、exit 0 |
| 4 | 全程 | **不得**出现黄条 `Issue workflow changed, reconciliation needs to be performed` | 校验 `C1` |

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

> ⚠️ **`scripts/setup-blocks.mjs` 是 `#97` 之前的遗留物，不要跑**：它先 `POST /issue-link-specs`
> （该端点 16.x 上 404），再 `podman exec … psql` 直写 `o_linkspec`，且 `o_opposite` 写的是
> `NULL`——即**对称** Blocks。跑它等于把 `#97` 打回原形（`Blocked By` 不存在、方向被 DSL 抹平）。
> Blocks 一律按 §3 在 Admin UI 配。

## 2. 步骤 A —— `Tags`（多值 ChoiceField）

> 前置：以**全局管理员**登录（`~administration/**` 与 `GET /~api/settings/issue` 都要求管理员）。

| 步骤 | 动作 | 说明 / 为什么 |
| --- | --- | --- |
| A1 | 打开 `https://<host>/~administration/settings/issue-fields` | ⚠️ **全局** admin 面，**不带项目前缀**。带成 `https://<host>/<project>/~administration/settings/issue-fields` 会静默落到该项目 Overview 页（实测踩过）。页面标题应为 `Issue Custom Fields`。 |
| A2 | 确认现有行 | 干净实例：`Type / Priority / Assignees / Build` 四行；本实例已 bootstrap 过，多一行 `Tags`。 |
| A3 | 点页面左上 `+`（悬停提示 `Add custom field`） | 弹窗第一屏只有一个下拉：`Issue Field Type * Choose One`。 |
| A4 | 下拉选 `Enumeration` | 选项顺序即 `Choose One / Text / Enumeration / User / Group / Checkbox / Integer / Float / Secret / Date / Date Time / Pull Request / Issue / Iteration / Build / Commit`。选错成 `Text` 就没有 `Available Choices` 段，当场看得出。 |
| A5 | `Name` = `Tags`；`Description` 留空 | 名字必须全局唯一，重名会报 `This name has already been used by another field`。 |
| A6 | **勾** `Allow Multiple` | 默认不勾（`InputSpec.allowMultiple=false`）。不勾就不是多值 → 校验 `A2a` 红。 |
| A7 | `Available Choices` 保持 `Use specified choices`，对下表 5 行逐行点 `Add new`(+) 填 | 见下方「雷区」。 |
| A8 | **取消** `Include When Issue is Opened` | = `promptUponIssueOpen=false`（默认 true）。不取消 → 新票会被补一个 `"Tags": null` 位（`DefaultIssueService.addMissingFields`），`#89` 的「精确集合相等」断言就写不出来。 |
| A9 | `Allow Empty Value` 保持不勾；`Applicable Projects` 留空 | 默认即 `allowEmpty=false` / `applicableProjects=null`。 |
| A10 | `Save` | 保存后列表出现 `Tags \| Enumeration`；**不应**出现黄条（见 §5）。 |

规格表（唯一真相 = `BOOTSTRAP_SPEC`；本表由守卫逐项对拍）：

| Value | Color |
| --- | --- |
| `wayfinder:map` | `#1f6feb` |
| `wayfinder:research` | `#8250df` |
| `wayfinder:prototype` | `#bf8700` |
| `wayfinder:grilling` | `#cf222e` |
| `wayfinder:task` | `#1a7f37` |

### 雷区（每条都有 DOM 级证据）

1. **一行有 3 列，但只有 2 个 text input。**
   实测一个 choices 行的 `outerHTML`（节选）：

   ```html
   <td class="form-group property-value">        <input type="text" class="form-control clearable" value="">
   <td class="form-group property-color">        <input type="hidden" class="form-control" value="#0d87e9"><div class="pickr"><button class="pcr-button"></button></div>
   <td class="form-group property-applicableProjects"><input type="text" … placeholder="All projects">
   ```

   ⇒ **第 3 列是 `Applicable Projects`，不是色值框**。颜色只存在于该行的 `input[type=hidden]`
   （`Choice.color` 走 `@Color` → `ColorPropertyEditor.html` 只有一个 hidden input），
   要靠它有颜色必须点第 2 列的色块（Pickr）在色盘里填 Hex。
2. **把 Hex 打进第 3 列 = 把选项限定到不存在的项目。** 症状是建票时 **400**、错误信息只说
   `should take one or more of: …`，**不点名真因**。校验 `A2f` 专门盯这一点。
3. **颜色默认值是 OneDev 蓝 `#0d87e9`**（`Choice.java:26`），不动它就是错的 —— 5 组色值全部要手工设定。
4. **不要「删了重建」**：删除字段本身置 `reconciled=false`（`IssueFieldListPage.java:156`）。
   已经存在但不合规格 → 用 `Edit` 改（新增/修改选项值不置 false）。

## 3. 步骤 B —— `Blocks` 的 opposite 名

| 步骤 | 动作 | 说明 |
| --- | --- | --- |
| B1 | 打开 `https://<host>/~administration/settings/issue-links` | 全局 admin 面，同样**不带项目前缀**。表头：`Name` / `Name On the Other Side`。 |
| B2 | 点 `Blocks` 行（名字本身是链接） | 弹 `LinkSpecEditPanel`。 |
| B3 | **勾** `Asymmetric` | 勾上后才出现 `Name On the Other Side` / `Multiple On the Other Side` / `Linkable Issues On the Other Side` 三个字段（`LinkSpec.getOpposite()` 是嵌套 bean）。 |
| B4 | `Name On the Other Side` = `Blocked By` | 两名字不得相同（保存会报 `Name and name on the other side should be different`），也不得与既有 link 名冲突。 |
| B5 | `Multiple` = true；`Multiple On the Other Side` = true | 一张票可阻塞多个；也可被多个阻塞。 |
| B6 | `Save` | 列表该行应变为 `Blocks \| Blocked By`。 |

期望表格（本实例实测 `innerText`）：

```text
 | Sub Issues | Parent Issue |
 | Related | Related |
 | Blocks | Blocked By |
```

### 否定项（`#97` 裁定，机器化）

- **`Related` 不要补 opposite 名**：`Related` 是**对称语义**，补 opposite 会让 UI 与查询都暗示一个
  不存在的方向性 = 伪造语义。保持 `Related | Related`。
  机器判据：link 名**恰好 5 项**（补了会变 6 项 ⇒ 校验 `B1` / `B1a` 必红）。

## 4. 收尾校验（只读，3 条 GET）

### 4.1 取快照

在实例**任意页面**（同源）的 DevTools 控制台粘贴执行 —— 用的是页面自己的会话，
**不要**去取 token、**不要**手拼 curl：

```js
(async () => {
	const get = (p) => fetch(p, { credentials: "same-origin" }).then((r) => r.json());
	const [fields, links, setting] = await Promise.all([
		get("/~api/tod/get-valid-issue-fields"),
		get("/~api/tod/get-valid-issue-links"),
		get("/~api/settings/issue"),
	]);
	const snapshot = { fields, links, setting: { reconciled: setting.reconciled, fieldSpecs: setting.fieldSpecs } };
	copy(JSON.stringify(snapshot, null, "\t")); // 已进剪贴板，粘到 snap.json
	return snapshot;
})();
```

### 4.2 跑校验器

```bash
node scripts/verify-instance-bootstrap.mjs snap.json     # 或 cat snap.json | node scripts/verify-instance-bootstrap.mjs -
```

14 条轴（`A1 A1a A1b A2 A2a A2b A2c A2d A2e A2f A2g B1 B1a C1`），无写请求 ⇒ **幂等**：
连跑两次输出逐字相同。实测输出（本实例，2026-10-26）：

```text
PASS A1 get-valid-issue-fields 含 Tags —— {"description":"Expects one or more of: wayfinder:map, wayfinder:research, wayfinder:prototype, wayfinder:grilling, wayfinder:task","type":"array","items":{"type":"string"},"uniqueItems":true}
PASS A1a type=array + uniqueItems + items.type=string —— {"description":"Expects one or more of: wayfinder:map, wayfinder:research, wayfinder:prototype, wayfinder:grilling, wayfinder:task","type":"array","items":{"type":"string"},"uniqueItems":true}
PASS A1b description 逐个点名 5 个枚举（顺序亦然） —— "Expects one or more of: wayfinder:map, wayfinder:research, wayfinder:prototype, wayfinder:grilling, wayfinder:task"
PASS A2 settings/issue.fieldSpecs 含 Tags —— "Tags"
PASS A2a @type=ChoiceField + allowMultiple=true + allowEmpty=false —— ChoiceField allowMultiple=true allowEmpty=false
PASS A2b promptUponIssueOpen=false（关掉 Prompt upon issue open） —— false
PASS A2c applicableProjects=null（不得把选项限定到项目） —— null
PASS A2d choiceProvider=SpecifiedChoices 且恰好 5 个选项 —— SpecifiedChoices n=5
PASS A2e 选项 (value,color) 精确序列相等 —— [["wayfinder:map","#1f6feb"],["wayfinder:research","#8250df"],["wayfinder:prototype","#bf8700"],["wayfinder:grilling","#cf222e"],["wayfinder:task","#1a7f37"]]
PASS A2f 每个选项 applicableProjects=null（雷区：别写进第三列） —— [null,null,null,null,null]
PASS A2g 无默认值（defaultValueProvider / defaultMultiValueProvider 均 null） —— null / null
PASS B1 get-valid-issue-links 恰好 5 项 —— ["Sub Issues","Parent Issue","Related","Blocks","Blocked By"]
PASS B1a 名字集合精确相等（含 Blocked By；Related 不得多出 opposite） —— ["Sub Issues","Parent Issue","Related","Blocks","Blocked By"]
PASS C1 settings/issue.reconciled=true（未被打脏） —— true
BOOTSTRAP: PASS (14/14)
```

`echo $?` → `0`。

### 4.3 三条端点的原始形状（不跑脚本时的肉眼核对）

`GET /~api/tod/get-valid-issue-fields` → `Tags` 一项（**只有** `type/description/items/uniqueItems`，
**没有** `allowMultiple`、**没有** `color`、**没有**枚举数组 —— 见 `#85`）：

```json
"Tags": {
  "description": "Expects one or more of: wayfinder:map, wayfinder:research, wayfinder:prototype, wayfinder:grilling, wayfinder:task",
  "type": "array",
  "items": { "type": "string" },
  "uniqueItems": true
}
```

`GET /~api/tod/get-valid-issue-links`：

```json
["Sub Issues", "Parent Issue", "Related", "Blocks", "Blocked By"]
```

`GET /~api/settings/issue` → `fieldSpecs[]` 里的 `Tags`（`allowMultiple` / `color` 只能在这里断）：

```json
{ "@type": "ChoiceField", "name": "Tags", "description": null, "allowMultiple": true, "allowEmpty": false,
  "showCondition": null, "nameOfEmptyValue": null, "promptUponIssueOpen": false, "applicableProjects": null,
  "choiceProvider": { "@type": "SpecifiedChoices", "choices": [
    { "value": "wayfinder:map",       "color": "#1f6feb", "applicableProjects": null },
    { "value": "wayfinder:research",  "color": "#8250df", "applicableProjects": null },
    { "value": "wayfinder:prototype", "color": "#bf8700", "applicableProjects": null },
    { "value": "wayfinder:grilling",  "color": "#cf222e", "applicableProjects": null },
    { "value": "wayfinder:task",      "color": "#1a7f37", "applicableProjects": null }
  ] },
  "defaultValueProvider": null, "defaultMultiValueProvider": null }
```

同一份响应里 `reconciled: true`（全文顶层键：`stateSpecs / transitionSpecs / fieldSpecs / boardSpecs /
timeTrackingSetting / listFields / listLinks / namedQueries / issueTemplates / commitMessageFixSetting /
externalIssueTransformers / reconciled`）。

## 5. 打脏了怎么复原（`reconciled=false`）

- **症状**：所有 admin issue 页面、项目 issue 列表、新建票页顶部出现黄条
  `Issue workflow changed, reconciliation needs to be performed to make data consistent.
  You may do this after making all necessary changes`（`WorkflowChangeAlertPanel.html`，
  由 `onConfigure` 的 `!isReconciled()` 决定显隐）。
  影响面：**只影响 Web UI** 的内联字段编辑（`FieldValuesPanel`），**不影响** REST `POST /issues/{id}/fields`；
  但它是全实例级状态。
- **复原**：点该黄条里的 `reconciliation` 链接 → 级联跑完 → 横幅消失、`C1` 回绿
  （唯一 `setReconciled(true)` 通道，`WorkflowReconcilePanel.java:359`；**无 REST 等价端点**）。
- **触发来源**：走 REST 写 settings、或 UI 上改名/删选项值/删字段。本清单全程只做「加」，不会触发。

## 6. 幂等性（第二次跑同一实例）

| 面 | 判据 |
| --- | --- |
| 只读校验器 | 天然幂等：无写请求，两次跑输出逐字相同（实测两遍 `BOOTSTRAP: PASS (14/14)`）。 |
| 步骤 A（Tags） | 已存在且 `A1…A2g` 全绿 ⇒ **不做任何点击**。存在但字段存在、规格不符 ⇒ 用 `Edit` 修正（不删）。 |
| 步骤 B（Blocks） | `B1/B1a` 绿 ⇒ 什么也不点。若 `Blocked By` 缺失（对称 Blocks）⇒ `Edit` 勾 `Asymmetric` + 填名即可；补名**不会**置 `reconciled=false`（`LinkSpecEditPanel` 无 `setReconciled` 调用）。 |
| 判定总则 | 「已存在则跳过 + 只读校验证明它已正确」，而不是「脚本去重」。 |

## 7. 不覆盖（声明）

- 不改服务端、不 provision 其它字段、不写 `o_linkspec`（DB 直写出界）。
- 不覆盖非 issue 域的 admin 配置（OIDC / 邮件 / Agent / Groovy 等）。
- 本文件的写侧**没有任何自动化**：唯一的机器产物是只读校验器，及其守卫
  `test/guards/instance-bootstrap.guard.test.ts`（本文件的规格表与之一一钉死，改色值/改枚举/漏 `Blocked By` 即红）。
