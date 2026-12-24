# Issue tracker: OneDev (canonical) — Gitea archived

> **Dual-tracker routing (wayfinder):**
>
> - **Canonical: OneDev** via `pi-onedev` extension (`onedev_*` tools). Server: `https://www.onedev.test`. All new wayfinder maps/tickets live here. 地图与子票建在承载该工作的仓库所对应的 OneDev 项目（例：pi-bookmark 的适配地图建在 `pi-bookmark`）；仅跨仓库的基建决策建在 `infra`。不设固定的默认项目。
> - **Archived: Gitea** — `gitea.test` / `gh` CLI / `pi-gitea-rust` is read-only after migration (see `infra#9` Gitea 转入活跃归档). Do not create new maps there. Gitea reference kept below for historical lookup only.
> - **Agent entrypoint:** `docs/agents/issue-tracker.md` in any repo (this file). `blockingLinkNames`（阻塞 link 名 `Blocked By`）、project path, and operation examples below are authoritative for OneDev. Gitea operations are documented in the archived section at the end.

OneDev issue tracker via `pi-onedev` extension (tools `onedev_*`). Server: `https://www.onedev.test`.

## Tool surface — 9 叶 / 25 能力槽（唯一注册面）

`pi-onedev#214` 按 `#204` 的 24×8 表完成五面拆出：聚合工具 act 退场，工具面是 **8 叶**；`pi-onedev#248` 移植 `onedev_migrate` 成为第 9 叶（25 槽）。本文档里出现的每一个 `onedev_*` 名字都必须落在这 9 个之内：守卫 `test/guards/docs-tool-names.guard.test.ts` 会全量抽取本文档的工具名并与 `EXPECTED_ONEDEV_TOOLS`（`src/tool-surface.ts`，由 `src/tool-surface-map.ts` 的 `LEAF_TOOL_NAMES` 派生）求成员资格，写错名字当场点名 `docs/agents/issue-tracker.md:<行>`。

| 工具 | 槽 | 职责 | action |
| ---- | ---- | ---- | ------ |
| `onedev_issue` | 10 | 工单生命周期 + 子母工单一等公民 + 工单域的认领/关系边/检索 | `get` `create` `update` `close` `reopen` `list` `template` `claim` `link` `search` |
| `onedev_comment` | 4 | 评论留痕（ADR / 反证 / 门禁证据） | `add` `list` `edit` `delete` |
| `onedev_frontier` | 1 | wayfinder 就绪前沿（旧名 ready 硬切） | —（参数化查询：`project` / `blockingLinkNames` / `titlePrefix` / `query` / `closedStates` / `limit`） |
| `onedev_pull` | 1 | PR 读取面 | —（`pullId` 详情 / `query`+`limit` 列表） |
| `onedev_build` | 1 | 构建状态与日志 | —（`buildId` / `buildLogs`） |
| `onedev_plan` | 4 | 迭代 / 项目 / 工时 / 审计 | `iterations` `projects` `worklog` `audit` |
| `onedev_meta` | 2 | 环境自检与契约自省 | `context` `schema` |
| `onedev_attach` | 1 | 附件上传 / 回取清单 / 下载落盘 | —（`ref` / `attachmentPath` / `attachmentUrl`+`outputPath`） |
| `onedev_migrate` | 1 | 工单/评论迁移（dry-run 计划 + confirm 闸门 apply） | —（`scope` / `mode` / `refs` / `targetProject` / `targetRef` / `commentIds` / `deleteSource` / `tombstone` / `dryRun` / `includeAttachments` / `confirm`） |

## Hard facts — 踩过就会再踩

- **状态名全走 config（#156）**：`closedStates`（终态集，默认 `["Closed"]`）、`reopenState`（默认 `"Open"`）、`states`（别名表，如 `{"inProgress":"In Progress","inReview":"In Review"}`），`src` 内**不硬编码任何实例状态名**（`In Progress` / `In Review` 只存在于配置）。`update({targetState})` 的别名解析、closed 守卫、406 候选集全部是零 HTTP 纯函数（`src/issues/state-target.ts`），守卫 `test/guards/state-target.guard.test.ts` + `test/guards/state-transition-target.guard.test.ts` 钉住。

- **密级走独立端点（#66，一手实测 2026-10-26）**：`POST /issues/{id}/confidential`，`content-type: application/json`、**实体体就是那个布尔值本身**（`true` / `false`）；回读 `GET /issues/{id}` 的 `confidential` 字段为真值。创建接口的 `confidential` 字段**未在本实例验证** ⇒ 插件不往创建体里塞它，改为"建票后立刻置密 + 回读"。**定向授权面**（`POST /issue-authorizations` / `GET /issues/{id}/authorizations`）不在 #66 范围，另立票。

- **Sub Issues(spec 1) 是 1:N**：一张子票**只能有一个父**。迁移父子关系必须**先断旧边、再挂新边**（先挂会 400；`src/errors.ts` 会把服务端原话翻成「该工单已有一个父节点」）。断边先用 `onedev_issue({action:"link", linkAction:"list", ref})` 取 `linkId`，再 `linkAction:"remove"`。
- **`not` 必须带括号**：`not (has any "Sub Issues")` ✅ ／ `not has any "Sub Issues"` ❌ 406。括号是语法，不是风格。
- **`has any` 不加引号**：`has any "Sub Issues"` ✅ ／ `"has any" "Sub Issues"` ❌ 406。引号只包 **link 名字**这个操作数，不包算子。
- **无 link spec 枚举端点**（`/~api/link-specs` → 404）：DSL 只吃 link 的**名字**，数字 spec `id` 只用于**写边**（`specId: 3`）。`pi-onedev#72` 起 ready 的阻塞轴也只吃名字（`blockingLinkNames`，默认 `Blocked By`）——id 与名字的对应关系仍必须记在本文件里（写边用 id、查询用名字；改任一端都即断）。
- **issue 没有 label 实体**：OneDev 无 `IssueLabel`（`LabelSpec` 只服务 Project / Build / Pack / PullRequest；#23 / #28 裁定）。wayfinder 的角色/地图语义**只**承载在多值 `ChoiceField` 的 `Type` 里（成员：`wayfinder` + `map` / `research` / `prototype` / `grilling` / `task`），**标题不参与任何判定**（pi-onedev#153 / #155）；`onedev_frontier` 的地图排除也是字段谓词 `not ("Type" is "map")`。
- **`descriptionMode:"append"` 已可达（#92 已落地）**：`onedev_issue({action:"update"})` 现支持 `descriptionMode:"replace"`(默认) | `"append"`；`append` 是**读改写**（先 GET 当前正文再追加，非原子，并发编辑可能丢失），不是整段替换。前置校验在**任何 REST 调用之前**触发（正文逐字不变）：`append` 不带 `description` ⇒ VALIDATION；`description` 与 `descriptionEdits` 同传 ⇒ VALIDATION（互斥）。

- **正文局部改要锚点编辑，不要整篇重发（#42 已落地）**：`onedev_issue({action:"update", descriptionEdits:[{oldText,newText}]})`。三条硬约束：① 每个 `oldText` 必须**恰好命中一次**（0 次 / ≥2 次 ⇒ VALIDATION，回报**命中次数 + 最近锚点候选 / 命中行号**，且**零写入**）；② 所有 edits 对**同一份原始正文**匹配（非增量）⇒ 命中区间重叠会被拒；③ 原子：**一次 GET → 全或无 splice → 一次 POST**。与 `description` / `descriptionMode` **互斥**（同传 ⇒ VALIDATION 且零 REST）。

- **`POST /issues/{id}/description` 的 content-type 必须是 `application/json`（#42 事故证据）**：`text/plain` 会**返回 200 但完全不生效**（正文一字不改、`descriptionRevisionCount` 纹丝不动、无任何报错）。这是静默陷阱，所以插件把正文写入收进**唯一写入通道**，并由守卫断言请求头（`test/guards/description-edits.guard.test.ts` 轴 7：mock 复刻了该陷阱 —— 非 `application/json` 的写入 200 但不落盘）。**不要绕道 raw REST 改正文**。

- **工单模板是插件侧内置的（#81）**：服务端确有 `IssueTemplate` 模型，但本实例 `~api` 面**没有读模板的端点**。`onedev_issue({action:"template"})` 零 HTTP 渲染内置骨架：`map`（wayfinder 五段式：`## Destination` / `## Notes` / `## Decisions so far` / `## Not yet specified` / `## Out of scope`）、`research`（`## Question` / `## Findings`）、`task`（`## Question` / `## Work` / `## Done when`）。不带 `templateKind` ⇒ 返回模板目录（自省）。`create` 不传 `description` 而传 `templateKind` ⇒ 正文**自动回填**；`description` 与 `templateKind` 同传 ⇒ VALIDATION 且零工单。

<!-- wayfinder:blocks-spec -->
> Mapping: parent → spec 1 (Sub Issues / Parent Issue), blocks → spec 3 (Blocks N:N; `Blocked By` as asymmetric opposite name).
blockingLinkName: "Blocked By"
Wayfinder Blocks spec: N:N link spec named "Blocks" (multiple:true), provisioned with the **asymmetric opposite name** "Blocked By" (pi-onedev#97). Use for blocking edges; "Related" (spec 2) is for non-blocking associations. `onedev_frontier` filters on the link **NAME** "Blocked By"（入边那一侧），never on the numeric id.
<!-- wayfinder:blocks-spec -->

## Conventions — foolproof

| Topic | OneDev truth | Gotcha | Correct example |
| ------- | -------------- | -------- | ----------------- |
| **Project path** | Flat, full path required for query scoping | A bare name (`"Sub Issues"` criterion with `"Project" is "pi-inject"` matches nothing) | `"Project" is "pi-bookmark"` or full `trial-import-issue2-r2/carcoonzyk/pi-inject` — always full path, query value must be quoted |
| **cloneUrl from project create** | `onedev_plan({action:"projects", name})` returns `{id, project:{path, ...}, cloneUrl}` (HTTP clone root + path) | Do not construct URL manually — use returned `cloneUrl`/`httpCloneUrl` | `onedev_plan({action:"projects", name:"my-proj"})` → use `project.cloneUrl` for `git clone` |
| **Issue refs** | `projectPath#number` or `#number` with scope | Number is per-project, REST uses internal `id` | `infra#42`, `pi-ultra-compact#7` |
| **Batch usage** | Single object vs array both accepted by OneDev fields endpoint where relevant | `Assignees` expects array; single string is coerced | Single: `{"Assignees":["alice"]}`  Array: `{"Assignees":["alice","bob"]}` — always send array for assignees |
| **Links: parent vs blocks vs related** | `specId 1 = Sub Issues / Parent Issue` (hierarchical: source=parent, target=child), `specId 2 = Related` (symmetric non-blocking), `specId 3 = Blocks` (directional incoming-only blocking for wayfinder: source=blocker, target=blocked) | Stock instance only has 1 & 2 — Blocks（含 opposite 名 `Blocked By`）按 [实例 bootstrap 清单](instance-bootstrap.md) 在 Admin UI provision | Parent: `onedev_issue({action:"link", linkAction:"add", source:"map#1", target:"ticket#2", specId:1})`（或建票时直接 `parentRef`）  Blocking: `onedev_issue({action:"link", linkAction:"add", source:blockerRef, target:blockedRef, specId:3})`  Related: `specId:2` |

### Project flat path — detail

OneDev projects are flat (no folders). Query scoping uses `"Project" is "<full path>"` — the value must be the full path, slashes encoded as `%2F` on the wire (client does this via `URLSearchParams`). Example: `infra`, `pi-ultra-compact`. Do not use bare repo name fragments.

### cloneUrl from project create — detail

```typescript
const created = await onedev_plan({action:"projects", name:"wayfinder-demo"});
// created = { id: 55, project: { path:"wayfinder-demo", ... }, cloneUrl: "https://www.onedev.test/wayfinder-demo.git" }
const cloneUrl = created.project.cloneUrl; // use this verbatim for git clone
```

### Assignee vs batch, and parent-then-children creation

`Assignees` 是多值**字段**，不是列表 API：唯一的写路径是 `claim`（整字段覆写；省略 `user` ⇒ 当前登录账号，给 `user` ⇒ 指派给他人）。父子关系不需要「先建边后连边」两步——`create` 的 `parentRef` / `subIssues` 会顺手把 spec 1 边建好。

```javascript
// 认领（防竞态：check → set → 回读校验）
await onedev_issue({action:"claim", ref:"infra#10"})
// 代他人指派
await onedev_issue({action:"claim", ref:"infra#11", user:"alice"})
// 建地图，再建一张直挂它的子票（parentRef 自动建 spec 1）
const m = await onedev_issue({action:"create", project:"<归属项目>", title:"Map: <destination>", fields:{Type:["wayfinder","map"]}});
await onedev_issue({action:"create", project:"<归属项目>", title:"[wayfinder:task] Ticket A", parentRef:`<归属项目>#${m.number}`});
// 一次调用批量派生 N 张子票（= N 张工单 + N 条 spec 1 边）
await onedev_issue({action:"create", project:"<归属项目>", title:"Map 2", fields:{Type:["wayfinder","map"]}, subIssues:[{title:"A"},{title:"B"}]});
```

### Blocks vs Related — guidance

- **Blocks (spec 3, N:N, multiple:true)** — wayfinder blocking edges. Blocking is **directional incoming-only**: an issue is *blocked* (excluded from frontier) only when it is the link's `target` and its `source` neighbor is open (not in any configured terminal state). Graph convention: **blocker 恒置 source，blocked 恒置 target** (`source: blockerRef, target: blockedRef`). Having outgoing blocking edges (being `source`) never blocks this issue from readiness. Use exclusively for dependencies that gate readiness.
- **Related (spec 2, N:N, symmetric)** — non-blocking associations. Visible in UI but ignored by `onedev_frontier` blocking filter. Use for "see also" links.
- **Sub Issues / Parent Issue (spec 1, 1:N via opposite)** — hierarchy: source = parent (Sub Issues), target = child (Parent Issue). Use for map→tickets parent edges. Do NOT use for blocking — use Blocks instead.

## Operations (tool surface)

### `onedev_issue` — 工单生命周期与子母工单

- `get`: `ref`（`proj#12`；裸 `#12` 需配 `project`）+ `method`（`get`(默认) | `get_comments` | `get_sub_issues` | `get_parent` | `get_fields`）+ 输出裁剪 `include` / `exclude`
  - 字段族：`description`（正文）/ `fields`（字段值：本实例字段池全集）/ `counts`（12 个数字计数）/ `comments` / `links` / `tree`（`sub_issues_tree`，带 `truncated`）/ `hygiene`（正文卫生提示），以及 `all`。
  - **默认集 = `fields` + `counts`**；`include:[...]` 是白名单（`include:[]` = 只回最小集 `MINIMAL_KEYS`），`exclude:[...]` 在默认集上减。未知名 ⇒ VALIDATION 并**列出合法值**。
  - `include` / `exclude` / `verbose` **三者互斥**（`include:[]` 与"没传"语义相反，静默择一就是猜意图）⇒ 同传一律 VALIDATION 且零 HTTP。
  - `verbose:true` = `include:["all"]` 的**语法糖**（同一份投影代码，不是第二套实现）。
  - 没被 include 的族**不会发请求**（裁剪省的是 HTTP，不是"先全拿再删 key"）。
  - 最小集**恒带** `confidential`（密级是身份级信息）。
  - `method:"get"` 默认带**拓扑速判**：`has_parent` / `has_children`（严格布尔，根票恒 `false`）+ `sub_issues_summary:{total,completed}`（`completed` 以配置 `closedStates` 为准）。
  - `method:"get_sub_issues"` 配 `depth`：数字=层数（默认 `1`，只取直接子票）；`"all"`=真递归。节点预算 `MAX_SUB_ISSUE_NODES=100`，超限**必回** `truncated:true`（禁止静默截断）。节点计数键是 `returned`（pi-onedev#112 从 `total` 改名：它本来就是「返回节点数」）；这是**节点预算型**截断而非 offset 分页，故**不给** `nextOffset`。
  - `tree:true` 是 **已废弃的等价别名**，等价于 `method:"get_sub_issues"` + `depth:"all"`（同一份实现，不是第二套）；与不等价的 `method` 同传 ⇒ VALIDATION 且零 HTTP。
  - 父/子通道是 **DSL 下推**：子票 `any "Parent Issue" matching (…)`、父票 `any "Sub Issues" matching (…)` —— 一次请求取整层（含 state/title/number），不是逐票 `GET /links`。
- `create`: `project` + `title`，可选 `description`、`parentRef`（直挂父单，自动建 spec 1 边）、`subIssues:[{title,description}]`（批量派生并挂载）、`confidential`（#66 密级；建票后立刻走已验证的置密端点并回读，非布尔 ⇒ 一张票都不建）、`templateKind`+`templateVars`（#81 模板回填：不传 `description` 时由内置骨架渲染正文；与 `description` 互斥，`templateVars` 无 `templateKind` 也报错，两者都在**建单之前**判、零工单零请求）、`fields`（#61 工单字段写入，见下节）
- `update`: `ref` + `title` / `description` / `descriptionEdits` / `confidential` / `fields`（任一即可），可选 `descriptionMode:"replace"`(默认，整段覆盖) | `"append"`（先读当前正文再追加，用空行分隔；GET-modify-write，**非原子**）。不传 `descriptionMode` 时行为与旧版完全一致；`append` 不带 `description`、或 `description` 与 `descriptionEdits` 同传 ⇒ VALIDATION（均在任何 REST 调用之前报错）。`descriptionEdits:[{oldText,newText}]` 是锚点外科编辑：每个 `oldText` 必须恰好命中一次（否则 VALIDATION + 命中次数 + 锚点候选，**零写入**），所有 edits 对同一份原始正文匹配（重叠即拒），原子一次 GET → 一次 POST，返回 `descriptionDeltas`（每条锚点/行号/长度变化）；与 `description`、`descriptionMode` 均互斥。`confidential` 走 `POST /issues/{id}/confidential`（实体体即布尔值），**写后回读**校验：回读不匹配 ⇒ `UPSTREAM`，绝不假报成功。`fields` 走 **`POST /issues/{id}/fields`**（**整体替换**，不碰 title/description），写后回读逐字段校验，`updated` 里出现 `"fields"` 并带回回读值
- `close`: `ref` 或 `refs:[...]`（批量、部分失败不中断 → `{total,succeeded,failed,results}`，成功项=op brief、失败项=`{ref,code,message}`）+ 可选 `comment` + 可选 `fields`（状态流转字段写入：工作流 **promptFields** 强约束靠它过关；批量时同一份字段应用到每个 ref，形状在发请求前校验）；内置 **Map Guard**：父单 `Type` 含 `map` 的根单不会被连带关闭（真要关须显式 `closeMap:true`）
- `reopen`: `ref`（单个）+ 可选 `comment` + 可选 `fields`（同 `close`）
- **状态流转面（#156，`update` 的第三类写入）**：`update({ref, targetState, comment?, ...})` 切到**任意非终态**（`In Progress` / `In Review` / 自定义态）。`targetState` 收**真名或 config `states` 别名**（键与输入都大小写不敏感；未命中原样透传让服务端说话）。四条零 HTTP 前置：终态目标（`closedStates` 内任何状态）⇒ `VALIDATION` 并指路 `close`（**关单入口唯一**：`close` 是唯一挂 **Map Guard** 的路径，多一个入口 = 守护可被绕过）；`comment` 无 `targetState`（update 没有独立评论通道）⇒ `VALIDATION`。已在目标态 ⇒ 零 POST + `noop:true` + `comment` 不写（幂等）。流转后**回读** `GET /issues/{id}`：回读态 = `readbackState`，与目标不一致（实例自动流转会在写入后抢方向盘：推分支→`In Progress`、开 PR→`In Review`）⇒ `stateWarning`；回读不可用 ⇒ `stateVerified:false`（**不**谎报“被改写”）。字段/正文写入排在流转**之前**，故一次调用可「改字段 + 切状态 + 留痕」。
  - **父票派生告警**（`#156` 追加 / `#158`）：实例的父子流转规则是「父票状态完全由子票派生」（子票有 Open ⇒ 父票 Open；有 In Progress/In Review ⇒ 父票 In Progress；全 Closed ⇒ 父票 In Review）⇒ 对**有子票的票**手工设 `targetState` 几乎注定被覆盖。故本次带 `targetState` 时额外查一次 `GET /issues/{id}/links`（判定复用 `map-guard.ts` 的 `SPEC_SUB_ISSUES` + `fetchIssueLinks`：本票是 spec 1 边的 **source 侧**才算父票），命中则响应带 `derivationWarning`；**无子票 ⇒ 该键不存在**（不是空字符串）。links 查询失败 ⇒ 不告警也不失败（提示不是守卫）；请求预算：带 `targetState` +1 次 GET，不带则不变。
  - **反方向：子票推进的父票连带告警 `parentWarning`**（`#156` 追加 · 实战踩坑）：真正被踩到的是反方向——有人在**子票**上做正常的状态推进，父票（常是一张活地图）被连带推着走，还在父票上留下一串自动流转评论，当事人**根本不会意识到自己动了父票**。故同一次 `GET /issues/{id}/links` 里同时判两个方向：本票是 spec 1 边的 **target 侧** ⇒ 它是子票，`sourceId` 就是它的父票 ⇒ 响应带 `parentWarning`，且文案**点名父票的 web 引用**（`path#number` / `#number`）。**为什么多花一次 GET**：links 边只给 `internal id`，而 `internal id 1767` 对人不可读、对 agent 等于「请再发一次请求去翻译」——把成本转嫁给调用方比自己付一次更差（`#156` 评论 6117 的裁定）；该告警只落在「带 `targetState` 且本票有父票」这条窄路径上。**降级**（提示不是守卫）：父票 GET 失败 / 编号不可用（权限、已删除、字段缺失/null）⇒ 退回 `internal id` 形态并在文案里**显式声明「父票引用解析失败」**，**流转照常成功**，且绝不产出 `#undefined` / `#null` / `#NaN`（编号可用性闸门只认正整数）。纪律与 `derivationWarning` 完全同构：**无父票 ⇒ 该键不存在**（键存在性断言，「一律返告警」蒙不过去）；links 失败 ⇒ 两个键都不存在且流转照常成功。**请求预算**：不带 `targetState` ⇒ 0 次；带且**无父票**（含有子票的父票）⇒ 1 次（仅 links）；带且**有父票** ⇒ 2 次（links + 父票 GET，多父票时每父票 1 次）。判据实现收在 `src/issues/relation-warnings.ts`（纯函数 `relationWarningsFromLinks` 是方向的唯一判据源）。
- `list`: `project` / `state` / `query`（原始 DSL）/ `limit`（默认 50）/ `offset`（单页窗口；给了 offset 即绕过自动翻页）
  - 返回形状：`{returned, truncated, nextOffset, issues, hint?}`（pi-onedev#112）。**旧的 `total` 已删**——它的值只是返回条数，却在冒充「一共有几条」；真总数拿不到就**省略**，绝不塞返回条数。
  - `truncated` = 本次返回**未证明**覆盖全集（分批路径已观察到短页/空页 ⇒ `false` + `nextOffset:null`；因 `limit` 上限而停且没见过短页 ⇒ `true` + `nextOffset` 指向续读点）。`offset` 单页窗口只有一次请求，故走保守判据：满窗口一律 `truncated:true`（猜「刚好取完」猜错就是静默少给）。
  - 完整性判据的**单一真相**在 `src/list-envelope.ts`（与 `onedev_comment list`、`pulls`/`builds`/`iterations` 共用同一份计算）。

转换都走 `POST /issues/{id}/state-transitions`（载荷 `{state, fields, comment}`）；已在目标态时幂等（`noop:true`）。目标态来源：`close` → `closedStates[0]`、`reopen` → `reopenState`、`update` → 调用方给的 `targetState`；406 自定义态拒绝时 hint 会列出候选状态名——候选集 = `states` 别名表取值 + `closedStates` + `reopenState`（**不再掺 stock 四态**：本实例真名是 `In Progress`/`In Review`，stock 名单与它对不上）。

**promptFields 缺字段（#69）**：若实例给流转配了 `promptFields`（如强制 `Resolution`），不带 `fields` 会被服务端拒绝。拒绝文案命中必填语义时，错误信封升格为 `code:"STATE_TRANSITION"` 并在 **message + hint** 里点名缺的字段（服务端未给字段名时明说"未给出字段名"，不臆造），照提示在 `fields` 里补齐即可过关。

**工单字段（#61 / #151 / #155）**：`Type / Priority / Build / Assignees` 全是 `GlobalIssueSetting.fieldSpecs`（Issue 实体本身没有 type/priority 属性）——不存在「只能写自定义字段」的限制，也不存在「只能写标签字段」的限制；字段清单的唯一来源是 `src/issues/known-fields.ts` 的 `KNOWN_ISSUE_FIELDS`，工具文案由它渲染。（`pi-onedev#155` 把旧的 `wayfinder:*` 复合枚举字段整套退役，角色语义 100% 在 `Type`。）

三个 action 的 `fields` 语义**各不相同**，别混：`create` 进 `POST /issues` 的 `fields` 键（服务端**先校验再建单** ⇒ 非法值不会留下半张票）；`update` 走 `POST /issues/{id}/fields`（**整体替换**该字段值，不是 PATCH，也不混进 title/description 通道）；`close`/`reopen` 的 `fields` 是状态流转的 **promptFields**（工作流必填字段，随 `state-transitions` 发送、只对本次流转生效）。形状：`{ "<display name>": <标量或 string[]> }`，多值字段用数组（如 `{"Type":["Bug","wayfinder"]}`、单值如 `{"Priority":"Major"}`）；键是字段 **display name**，不是 id。

- **写后回读**：两条路径都回读 `GET /issues/{id}/fields` 逐字段比较（集合相等，故服务端把标量收成数组不算失败）；`update` 回读不一致 ⇒ `VALIDATION` **响亮失败**（服务端 `200` ≠ 值已落地），`create` 因票已建出只给 `fieldsWarning`。
- **拒绝信封**:三种实测形态都归成 `code:"VALIDATION"` 并**点名字段 + 列可选值**（可选值来自 `onedev_meta({action:"schema", schemaAction:"fields"})` 同源自省）:`Invalid choice values: [x]`(400,原文**不含字段名**)→ 插件自己认领;`Invalid fields: X (value must not be empty...)`(400)→ 点名 `X`;`Undefined field: X`(**406**,按状态码会被误映射成 `STATE_TRANSITION`,故信封显式盖 `VALIDATION`)。
- **形状前置**：空对象 / `null` 值 / 数组含非标量在**零 HTTP** 就报错 —— `null` 在服务端被当成"未提供"（静默无操作），要清空多值字段请显式传 `[]`（字段需 `allowEmpty=true`）。

### `onedev_comment` — 留痕锚点

- `add`: `ref` + `content`（markdown）
- `edit`: `ref` + `commentId` + **`content`（整篇新正文）或 `edits`（锚点外科编辑，二者互斥）**。锚点批对**原评论正文**匹配（不增量）、`oldText` 必须恰好命中一次（重叠出现也算歧义 ⇒ 拒绝）、命中区间重叠 ⇒ 拒绝；**行尾空白是唯一宽容项**（不做 NFKC / 引号 / 破折号映射），命中方式在 `deltas[].matchedBy` 里可见。`edits` 接受数组 / 单个 `{oldText,newText}` 对象 / JSON 字符串形态。服务端编辑**零审计** ⇒ 本工具在同一事务里追加一条 `## 【更正】` 评论（含逐条 `### 变更` + 新文 sha256）；`revisionCount` 三用（初读基线 / POST 前重读守卫 / 写后 +1 效果证明），失败信封带机器可读 `details.applied` ∈ `no|compensated|uncompensated|unknown`（`uncompensated` / `unknown` ⇒ **禁止重放**）。最终正文 > 100,000 字符 ⇒ 预检拒绝（服务端 `EntityComment.setContent` 是**静默 abbreviate**）
- `list`: `ref` + `limit`（窗口大小，默认 50，**客户端上限 200**；超上限或非法值 ⇒ VALIDATION 响亮报错，绝不静默钳制）+ 可选 `order:"asc"`(默认，最早在前) | `"desc"`（最新在前，直接读长命工单/地图的尾部裁决）+ 可选 `offset`（0-based 窗口起点，作用在 `order` 排序**之后**；超出总数返空集而非从头重来）
  - 返回 `{order, sort:"created", offset, limit, totalCount, returned, truncated, nextOffset, comments, hint?}`（不再是裸数组；客户端 `(date,id)` 全序排序，`desc` 为精确逆序；评论项含 `revisionCount`/`edited`，#191）；窗口未覆盖全部评论时 `truncated:true` + `hint` 指路。服务端 `GET /issues/{id}/comments` **不接受 offset/count**（#88 实测），窗口只能在客户端做——**不承诺带宽优化**，省的是上下文

### `onedev_frontier` — 就绪前沿

`onedev_frontier({project:"<归属项目>"})` — 非终态(`closedStates`)+ 未指派 + 无开放**入边**阻塞(方向性 incoming-only:target 侧且 source 仍开放才阻断;自己作为 source 阻塞别人不影响自身就绪);按 `not ("Type" is "map")` 排除地图根单、按 spec 1 子边排除有子单的父单,仅返可认领叶子。可选 `titlePrefix`(`"Title" contains`)、原始 `query` 透传(and 追加在末位)、逐次 `closedStates` 覆盖。阻塞轴默认按 link 名 `Blocked By`(`#97` 给 Blocks 补的 opposite 名)--不需要传任何参数,也**不能**关闭。

**`mapRef` — 图归属锚点（#96）**：`onedev_frontier({mapRef:"infra#84"})` 把前沿锚定到某张地图，只返该地图的 Sub Issues 子单。`mapRef` 走**既有 ref 文法**(`#84` / `infra#84` / `84`)--带项目前缀时 `project` 可省(项目取该前缀),裸 `#84`/`84` 仍需配 `project`;两者都给且**不一致 ⇒ fail-fast 不发请求**。省略 `mapRef` 即纯项目扫描。

**全部下推为服务端 query（#96 → #72 → #221）**：未指派（`"Assignees" is empty`）、叶子性（`not (has any "Sub Issues")`）、图归属（`any "Parent Issue" matching (…)`）与阻塞（`not (any "Blocked By" matching ("State" is not "Closed"))`）**全部下推为 list query**（改造前 2N 次跟单，`#96` 后 1+K+M，`#72` 后每条锚点 query 恒 1 次）。`#221` 起「每锚点 1 条前沿 query + 1 条容器探测 query」：容器探测是结构轴（`has any "Sub Issues"`），因为叶子性只是**判定**不是**投影**，行载荷里没有字段能区分叶子与容器；请求数只随**容器**增长、不随票数增长。per-candidate 的 `GET /issues/{id}/fields`、`GET /issues/{id}/links` 与 `GET /issues/{id}` 三趟跟单已全部删除。

**阻塞过滤恒开且由服务端执行（#72，作废 #82 的「必填 + 显式 [] 关闭」契约）**：`blockingLinkNames?: string[]` 默认 `["Blocked By"]`，参数**可省**——省略即默认过滤，因为「忘传」这个动作在下推后物理上不存在（谓词恒在 query 里）；反之 `[]` 是 `VALIDATION` 错误（“关闭过滤”状态已不存在），返回体里也没有 `blockingFilterApplied` 这种恒真字段。实例若**没配**该 link spec，DSL 会拒绝（语法错 406；未知 spec 名 live 实测 `HTTP 500 Link spec not found: <name>`），工具报**结构化错误**点名叫缺哪个名字并指路 `~administration/settings/issue-links`，**绝不退回未过滤集合**。方向反例：把名字写成 `Blocks`（出边）会把“我阻塞别人”的票误踢出前沿——这是合法语法、语义错，守卫专门点名。

### `onedev_issue` 的工单域动作（pi-onedev#213 回并）

- `claim`: `ref`（+ 可选 `user`）— anti-race: check → set → 回读校验。可选 `start:true`（#156）：认领成功后切到 config `states.inProgress`（如 `In Progress`），**失败分离**——认领成功 + 流转失败 ⇒ `claimed:true` + `stateWarning`（票已经归你了，假装没认领就是撒谎）；未配置 `states.inProgress` ⇒ 零 HTTP `VALIDATION`（不硬编码状态名、也不静默无操作）
- `link`: `linkAction:"add"|"list"|"remove"`；add 用 `source` / `target` / `specId`，list 用 `ref`，remove 用 `linkId`
- `search`: `query`（OneDev DSL）+ 可选 `project` / `limit` —— 与 `list` **同一条读路径**（同一信封 `{returned, truncated, nextOffset, issues}`），只是 `query` 必填

### `onedev_pull` / `onedev_build` — 只读聚合面（单动作叶，无 action 开关）

- `onedev_pull`: 列表（`query` / `limit`）或单个（`pullId`）。列表响应带 `{returned, truncated, nextOffset}`（pi-onedev#112；此前是**裸数组**，调用方只能靠数长度猜「是不是全集」）
- `onedev_build`: 列表（`query` / `limit`）或单个（`buildId`，+`buildLogs` 取日志流）

### `onedev_plan` — 迭代 / 项目 / 工时 / 审计（4 槽）

- `iterations`: 列表（`query` / `limit`）或单个（`iterationId`）。只给 `project` 不给 `ref` ⇒ 项目级迭代列表；给 `ref` ⇒ 工单所属迭代（服务端回全量数组 ⇒ 额外带**真的** `totalCount`）
- `projects`: 无参=列表；`ref`=取单个（拿 `cloneUrl` / `httpCloneUrl`）；`name`(+`description`)=创建（创建后把 group `pi-agents` 授 Code Writer）
- `audit`（#64）: `ref` + 可选 `auditOrder`(`asc`|`desc`) / `limit` / `offset` — 变更审计时间线，每条归一成 `{kind, summary, unknown, detail?}`；正文类变更**只报字符数**
- `worklog`（#65）: `worklogAction:"list"|"log"|"estimate"` + `minutes`(+`note`) — 工时流水与预估工时。**406 = 能力缺口**（`{ok:false, diagnosis:"unavailable", missing:[...]}`），403 才是无权限（错误信封 `code:"AUTH"`）

### `onedev_meta` — 环境自检与契约自省（2 槽）

- `context`: `whoami` | `health` | `config` — 连不通时先跑 `health`
- `schema`（#73）: `schemaAction:"fields"|"links"|"query"|"commit-rules"|"issue-settings"|"all"`（+`project`/`branch`/`maxChars`）— 契约自省。`all` 回**能力矩阵**：每个端点一条 `diagnosis`，`forbidden`(403) / `not-found`(404) / `unavailable`(406) 各自可辨

### `onedev_attach` — 附件（1 槽）

- `{ref, attachmentPath, attachmentName?}` — 二进制证据上传（octet-stream 原始字节），回 `{url, absoluteUrl, markdown, bytes}`；`url` 直接写进 markdown
- `{ref}` — 回取清单（`#192`）：只扫正文/评论里的 `/~downloads/` 引用，`coverage:"markdown-referenced"` + `maybeUnlisted:true`，含 `invalidRefs` 与 `scanned`；零下载请求
- `{attachmentUrl, outputPath, overwrite?}` — 下载落盘（`#192`）：同源白名单 + 64MiB 限流 + sha256 + 默认不覆盖，临时文件必清理
- 三者**无 `action` 开关**（`#214` 单动作叶）：键取值为空/合法组合决定子形状；upload 键与 download 键混用 ⇒ 零请求 `VALIDATION`

### 三条硬事实（踩过就会再踩）

- **附件上传是纯二进制**（`#64` 一手实测）：`POST /issues/{id}/attachments/{name}`，`@Consumes(application/octet-stream)`，实体体是**原始字节**；回**裸文本 URL** `/~downloads/projects/{projectId}/attachments/{uuid}/{name}`。发 json 会 415；同名会被服务端改写成 `name_2.ext` ⇒ **以响应 URL 里名字为准**。权限是 `canModifyIssue`（不是 canAccessIssue）。
- **审计流的 `data` 是多态载荷**：每条 change 形如 `{id, date, data:{"@type":"Issue<X>ChangeData",...}, issueId, userId}`（`@ManyToOne` 被改名成 `issueId`/`userId`，**没有** user 对象）。`IssueDescriptionChangeData` 带**整篇正文** ⇒ 插件只回字符数；未知 `@type` 标 `unknown:true` 并列出字段名。
- **工时面是订阅特性（406 ≠ 失败）**：`POST /issues/{id}/own-estimated-time`（体是**裸 JSON 整数**）与 `POST /issue-works`（体是**扁平 FK** `{issueId,userId,minutes,note}`，嵌套 `{issue:{id}}` 会 400 `Unrecognized field`）都要「订阅 + 项目时间跟踪」；`GET /issues/{id}/works` 反而**不查订阅**（读得到、写不了是常态）。406 由 `capability.ts` 翻译成能力缺口；403 走错误信封 `code:"AUTH"`。
- **自省分权限层**（`#73` 一手实测）：`/tod/get-valid-issue-fields` / `get-valid-issue-links` / `get-issue-query-description` 只要求登录；`/tod/get-commit-message-requirement` 还要 `canWriteCode`；`/settings/issue` **要管理员**（非管理员 403）。`/tod` 的字段枚举只以散文形式躺在 `description`（`Expects one of: A, B`），结构化值与色值只在 `/settings/issue.fieldSpecs[].choiceProvider.choices[]` ⇒ 插件分层自省并标明 `choicesSource: "issue-setting" | "description"`。`/tod/get-issue-query-description` 实测 10.9KB ⇒ 默认只回 4000 字符（`maxChars` 可调，上限 20000）。

### `onedev_migrate` — 迁移（194a dry-run + 194b apply）

`onedev_migrate(scope:"issue"|"comment", mode:"copy"|"relocate", refs, targetProject | targetRef, ...)`。决议 #189 的契约：**不改服务端 ⇒ 只有「复制 + 退役」，没有 move**（无 `movedTo` stub、无编号延续）；`relocate` = 复制成功后关源单 + 源单留指针评论，**永不删除源单**。

- **保真度（写死在工具 description）**：零损失 = 标题/正文/confidential/字段/评论正文/原作者（admin token）/链接/附件字节/父子树/迭代/预估工时/状态；降级 = 编号（重新发号）/提交时间/提交人/评论时间/评论编辑历史/变更历史/工作日志（一律文本化）；不可得 = `movedTo` stub、原子性（评论时间由服务端重打、附件为下载重上传复制而非物理搬移）。
- **dry-run 报告分节**（一次只读计划，**零 POST/PUT/DELETE**）：`fields / states / links / comments / attachments / refs / scheduling / degradations / blockers`，另有 `idempotency`（marker + 只读预检结果）与 `writes:{performed:0, planned}`。`comments` 复用 #191 的 `(date,id)` 升序；`attachments` 复用 #192 的 markdown 引用清单；`scheduling` 给源迭代（按服务端 `isSelfOrAncestorOf` 判据标 `targetCompatible`）与 `ownEstimatedTime`（`visible:false` ⇒ 降级项）。
- **引用（#189 Q2=A）**：集合内 `#N` 改写为新号（dry-run 目标号未知 ⇒ 记 `unresolved` 并限定为源项目）；集合外一律限定为 `{project}#{N}`。**绝不允许裸 `#N` 落到目标项目**——裸号不会悬空，它会静默错指到目标项目里真实存在的另一个工单。报告 `refs:{rewritten,qualified,unresolved,ambiguous,typedQualified}` + 明细前 50 条（`details[].ambiguous` / `details[].typed`）。
- **什么算裸号：以 OneDev 渲染权威为准，不自己发明判据**（server-core `entityreference/ReferenceUtils.java:28` 的 PATTERN，实现在 `src/migrate/ref-context.ts`）。三条推论：① 前缀是 `^|\W+`，且 Java 默认 `\W` 是 **ASCII** ⇒ 只有 ASCII 词字符前缀（`a#1` / `other/x#1`）算已限定；`问题-#7`、`(#7)`、`:#7`、`"#7"` **都会被渲染成当前项目引用**，必须限定（把它们当"不是裸号"跳过 = 静默错指）。② `build #3` / `workspace #4` / `pr #5` / `pull request #6` 是 build/workspace/PR 引用，**不是 issue 号** ⇒ 只做**带映射限定** `build {project}#3`（权威 PATTERN 允许 type 组与 projectPath 组并存），并计入 `typedQualified`；**绝不**按 issue 映射改号（build 3 → issue 500 是把事实写错），也**绝不**跳过（跳过会让它落进目标项目后指向目标项目的 build #3，与裸号同构的静默错指，评审 P2-1）；`issue #42` 仍是 issue 号。③ `IGNORED_TAGS={code,a}` ⇒ 围栏/行内代码里的 `#N` 不改；链接目标 `[x](#7)`、链接定义与裸 URL 的 `#7` 是 href 不是正文，改了会写坏 URL。④ 全十进制 `#123` / `#123456` 形似 CSS 颜色 ⇒ **照旧安全限定**（方向安全：只过度限定、不错指），但单独记 `ambiguous: "hex-color-like"`，不静默改写。**标记口径与实现严格对齐**：6 位无条件标；3 位**只在紧邻冒号（`color: #123` 这种 CSS 声明分隔符）时**标——否则任何三位工单号（`#196`）都会被刷成噪声。
- **规格缺失**（目标没有该字段 / 枚举值 / 状态 / 链接规格）⇒ 只进报告项，**不抛错、不自动创建**。链接的 specId↔name 无 REST 读口（`/~api/link-specs` 404，`/tod/get-valid-issue-links` 只给名字）⇒ `links.verified:false` + degradation，apply 前人工核对。
- **幂等**：目标正文写 `<!-- pi-onedev:migrated-from:{project}#{number}:{sha8} -->`（sha8 = 源快照稳定摘要）；重跑按 marker 只读预检命中即 `action:"reuse"`，源已变（同号不同 sha8）⇒ `action:"conflict"` + blocker，绝不静默覆盖。
- **安全默认**：`dryRun` 默认 **true**；写入需 `dryRun:false` + `confirm` **与解析出的目标精确相等**（issue = 解析后的 targetProject 路径，comment = 解析后的 `{project}#{number}`）；缺/错 confirm ⇒ `VALIDATION` 且**零写入**。
- **apply 写入顺序**（issue）：读快照（评论按 `(date,id)` 升序）→ 幂等预检（marker 命中复用，sha8 不同 ⇒ `CONFLICT` 拒绝覆盖）→ 建单（先写全限定正文 + marker，零裸号；**同一步内** 按同 fork root 排期 `POST /issues/{id}/iterations` + 预估工时 `POST /issues/{id}/own-estimated-time`）→ 附件复制（下载 → `POST /issues/{id}/attachments/{name}` 重上传到**目标** issue group）→ 引用改写 → 评论逐条 POST（管理员 token ⇒ `userId` = 原作者；否则本人 + 首行 `> 原作者 user#id · 时间`）→ 链接 POST（未迁移对端保持跨项目原生链接，方向/specId 不变；**同 `(source,target,specId)` 的已有边跳过**并计入 `links.existingSkipped`，幂等重跑不重复建边）→ 状态**一次** `/state-transitions`（无同名状态/规格不可读 ⇒ 跳过并报告）→ provenance 写回正文尾部 → `relocate` 关闭源单 + 指针评论（**永不删除源单**）。单个附件失败记 `attachmentFailures` 并保留源 URL，迁移继续（`status:"partial"`）；迭代跨 fork root / `ownEstimatedTime` 不可见 ⇒ 不写、只报告（同样计入 `warnings`）。
  - 与 #194 §3 的一处**有据**调整：附件复制排在评论**之前**——URL 映射必须先于评论正文成形，否则只能事后编辑已发布的评论（管理员 token 下那些评论的作者是原作者，策略层不允许改他人的文）。
- **comment scope**：附件先复制进**目标 issue** 的 group 再改 URL → 目标单逐条 POST（marker `<!-- pi-onedev:migrated-comment-from:{ref}:{id} -->` 命中即跳过）→ `deleteSource:true` 即复制后**直接硬删**源条（pi-onedev#243 已去掉环境门；已搬过但源条还在的，续跑时补删）；墓碑**默认不写**（`tombstone` 默认 `false`），仅 `tombstone:true`（必须配 `deleteSource:true`，否则 VALIDATION）时**先写墓碑再硬删**。
- **半迁移信封**：中途失败时错误信封的 `details.partial` 点名 `failedStep / completedSteps / pendingSteps / resume{marker,targetRef}`（续跑按 marker；目标正文任何时刻都没有裸 `#N`）。

## Wayfinding operations

Used by `/wayfinder`. The **map** is an issue whose `Type` contains `map`(多值 ChoiceField 的成员判定;标题不参与); **tickets** are its child issues via `specId 1` (Sub Issues) and carry `wayfinder` + a role (`research` / `prototype` / `grilling` / `task`) in `Type`. 角色写在**字段**里而不是 label 上,因为 OneDev 无 IssueLabel 实体(见 Hard facts)--`onedev_frontier` 也正是按 `not ("Type" is "map")` 识别并排除地图根单。

- **Map**: `onedev_issue({action:"create", project:"<归属项目>", title:"Map: <destination>", fields:{Type:["wayfinder","map"]}})`
- **Child ticket**: `onedev_issue({action:"create", project:"<归属项目>", title:"<question>", fields:{Type:["wayfinder","task"]}, parentRef:mapRef})` — `parentRef` 直接建 spec 1 边；迁移一张**已有**子票时必须先断旧边再挂新边（spec 1 是 1:N，先挂会 400）
- **Blocking**: `onedev_issue({action:"link", linkAction:"add", source:blockerRef, target:blockedRef, specId:3})` — wayfinder Blocks N:N（方向性 **incoming-only**：blocker 恒置 `source`，blocked 恒置 `target`）。只有入边且 source 仍开放才阻断；`onedev_frontier` **默认**按 link 名 `Blocked By` 过滤（恒开，无需传参）
- **Frontier query**: `onedev_frontier({mapRef:"infra#84"})` — 该地图下无阻塞、未指派、无子单的开放子工单（叶子）。`mapRef` 走既有 ref 文法，`project` 可省；不给 `mapRef` 即整项目扫描
- **Claim**: `onedev_issue({action:"claim", ref:"infra#N"})` — 开工**前**认领，别双开
- **Resolve**: `onedev_comment({action:"add", ref:"infra#N", content:"<resolution>"})` → `onedev_issue({action:"close", refs:["infra#N"]})` → 把 pointer 追加进地图的 Decisions-so-far
- **Read a whole map**: `onedev_issue({action:"get", ref, include:["description","fields"]})`（要全字段族再上 `include:["all"]`）+ `onedev_comment({action:"list", ref, limit:100})`

## Setup / verification

**实例 bootstrap 走 Admin UI，不写脚本**：[instance-bootstrap.md](instance-bootstrap.md) —— `Blocks` 的 `Asymmetric` / `Blocked By`（`#97`）逐步清单，附只读校验器 `node scripts/verify-instance-bootstrap.mjs <snap.json>`（`BOOTSTRAP: PASS (4/4)`）与真实回读片段。（自定义字段侧已随 `pi-onedev#155` 退役，本文不再包含字段 provision。）

为什么没有 provision 脚本：`POST /~api/settings/issue` **无条件**置 `reconciled=false`，复原通道只有 UI（`#85` 实测）⇒ 走 REST 的脚本反而多一步人工。

⚠️ `scripts/setup-blocks.mjs` 是 `#97` 之前的遗留物（REST 404 → DB 直写 `o_linkspec`，且 `o_opposite=NULL` 即对称 Blocks）——**不要跑**，跑它等于把 `Blocked By` 打回去、方向被 DSL 抹平。

Verify（只读，两条 GET，见清单 §3）：`get-valid-issue-links` 恰好 5 项（含 `Blocked By`）；`/~api/settings/issue` 的 `reconciled` 仍为 `true`。

## Handling multiple specs

Stock OneDev ships `spec 1 = Sub Issues` (parent→child) and `spec 2 = Related` (symmetric). Wayfinder adds `spec 3 = Blocks` (or whichever `id` the DB allocates; script records the real id in the marker block above). Never hard-code `3` when **writing** edges. Readiness filtering is by link **name** (`Blocked By`), so a re-allocated id never changes the frontier query.

---

## Gitea (archived) — reference only

> **Status: archived — 已归档，勿执行。** 本节仅作历史查询参考：其中的 `gh` / `gh api` 命令（含 `--add-label` 打标、`dependencies` 连边）**不得执行**，OneDev 侧无 label、无 `gh` 等价物。Gitea `gitea.test` was the pre-migration tracker. All active wayfinder work is on OneDev (`infra`). Gitea is kept read-only for historical lookup. If you must inspect Gitea, use `gh` CLI; do not create new maps/tickets there.

### Gitea tracker — when to read this

- Repo: `git remote -v` inside a clone infers `<owner>/<repo>` for `gh`.
- Issues & PRs share one number space; resolve `gh pr view 42` vs `gh issue view 42`.

### Gitea conventions (archived)

- **Create**: `gh issue create --title "..." --body "..."` (heredoc for multi-line).
- **Read**: `gh issue view <n> --comments`, labels via `jq`.
- **List**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number,title,body,labels:[.labels[].name]}]'` with `--label`/`--state`.
- **Comment / label / close**: `gh issue comment <n> --body "..."`, `gh issue edit <n> --add-label "..."`, `gh issue close <n> --comment "..."`.

### Gitea wayfinding (archived)

- **Map**: single issue labelled `wayfinder:map` holding Notes/Decisions/Fog（Gitea 时代的 label；OneDev 侧地图身份已改为 `Type` 含 `map`）。`gh issue create --label wayfinder:map`.
- **Child**: sub-issue via `gh api` sub-issues endpoint; fallback: task list in map body + `Part of #<map>` in child body. Labels `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`); claimed ticket gets assignee.
- **Blocking**: native **issue dependencies** — `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>` where `blocker-db-id` is `gh api repos/<owner>/<repo>/issues/<n> --jq .id` (not `#number`/`node_id`). Live gate: `issue_dependencies_summary.blocked_by` (open blockers only). Fallback: `Blocked by: #<n>` line at child top. Unblocked when all blockers closed.
- **Frontier**: list map's open children (`gh issue list --state open` scoped to sub-issues/task list), drop any with `blocked_by>0` or open `Blocked by` line or assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`.
- **Resolve**: `gh issue comment <n> --body "<answer>"` → `gh issue close <n>` → append pointer to map Decisions-so-far.

### Where this lives

- **Canonical source for Gitea wayfinding**: `supi` reference or historical Gitea clones: `docs/agents/issue-tracker.md` (Gitea section). This OneDev file mirrors it for dual-tracker discoverability.
- **OneDev ↔ Gitea sync**: not bidirectional. OneDev is source of truth post-migration; Gitea docs frozen at migration point except for this archive notice. If Gitea must be updated, apply the same archive banner there and point to OneDev `infra`.

### Tracker choice for agents

```javascript
if (server === "https://www.onedev.test") {
  // use OneDev section above (onedev_*, Blocks spec 3, flat project path)
} else if (server === "https://gitea.test" /* gh CLI */) {
  // use Gitea archived section (gh, dependencies) — read-only
} else {
  // default to OneDev (canonical)
}
```
