# onedev — Agent 操作手册（L3 懒加载）

> 本手册供 agent 在需要深入操作本插件时按需阅读。

## 能力总览

| 工具 | 触发场景 | 关键参数 |
| --- | --- | --- |
| onedev_context 等 11 个 | OneDev 身份/项目/议题/评论/认领/链接/PR/构建/搜索/ready/迭代 | 见 SPEC.md 与各工具 description |

## 操作指引

### 工单引用解析（双空间回退 #4）

- 引用首选完整格式 `projectPath#number`；编号在该项目查不到时，扩展自动按**全局内部 id** 反查一次（create/get 响应里的 `id` 字段就是全局内部 id），命中同项目则换算真实编号继续执行，响应附 `resolvedBy: "id 97 -> pi-graphmem#31"`
- 反查命中的工单若属于**另一个项目**，不会静默改写目标（防误改/误关），改报「疑似误用全局内部 id」并给出映射建议
- 裸 `#N`/裸数字且未给 project 时：先试内部 id 空间，否则列出携带该编号的候选项目（而非只教格式）
- 三类报错文案（格式非法 / 编号在该项目不存在 / 疑似误用内部 id）集中在 `src/errors.ts` 构造

### 工单引用与 project 参数（#11）

- `onedev_comments` / `onedev_links` / `onedev_assignees` 均有可选 `project` 参数（默认项目作用域）；
  裸引用（`"#12"` 或 `"12"`）**必须**配合 `project`，否则无法唯一定位；完整 `"projectPath#12"` 引用可省略。

### 分页语义（#18 / #39 / #40）

- `onedev_issues action=list` 单批 count 与调用方期望条数 `limit` 解耦（#39 / #40）：未传 `offset` 时客户端自动翻页拉满 `limit`（单批请求 count 限制在服务端上限 100，跨页无缝拼接）；
- **评论 list 的客户端窗口化（#83）**：服务端 `GET /issues/{id}/comments` **不接受** `offset`/`count`（IssueResource 无分页参数，#88 实测），返回**全量数组** ⇒ 窗口化只能在客户端做，**省的是上下文而不是带宽**（服务端仍回全量）。
  - `order`: `"asc"`（默认，最早在前，与旧行为逐条 id 相等）| `"desc"`（最新在前，直接读长命工单/地图的**尾部裁决**）；
  - `offset`: 0-based 窗口起点，作用在 `order` 排序**之后**；超出总数 ⇒ 返回空集（**不**退化成从头重来）；
  - `limit`: 窗口大小，默认 50，客户端上限 `MAX_COMMENT_WINDOW=200`；超上限或非正整数 ⇒ `code: VALIDATION` **响亮报错**（绝不静默钳制）；
  - 返回形状：`{order, offset, limit, totalCount, returned, truncated, nextOffset, comments, hint?}`。`truncated` 是**单一真相**：`truncated ⇔ returned < totalCount`（窗口没覆盖全部评论），此时 `hint` 给出续读 offset 与 `order:"desc"` 提示；`nextOffset` 为当前顺序下的下一窗口起点（`null`=该方向已无更多）。
- `onedev_issues` 工具参数显式暴露可选的 `offset` 参数（0-based）；传入 `offset` 时为**单页窗口**语义：只发一次 GET（offset+count），单页 count 依然安全钳制在 <= 100，超限时在响应 `hint` 字段说明；不做续页循环。list 返回形状为 `{total, issues, hint?}`。

### 正文写入模式 descriptionMode（#92）

- `onedev_issue action=update` 支持可选 `descriptionMode`：`"replace"`（默认，整篇覆盖，与旧行为完全一致）| `"append"`（**先读当前正文**再以空行分隔追加，GET-modify-write，**非原子**，并发编辑可能丢失）；
- 不传 `descriptionMode` 时行为与接线前**逐字相同**（默认且唯一可达路径仍是 replace）；
- 两条前置校验发生在**任何 REST 调用之前**（正文逐字不变，绝不"先写半篇再报错"）：
  - `descriptionMode:"append"` 但无 `description` ⇒ `code: VALIDATION` 报错（只 append 而无新正文是"什么都不会发生"的请求，静默放过会被误读成追加成功）；
  - `description` 与 `descriptionEdits` 同传 ⇒ `code: VALIDATION` 报错（#42 锚点外科编辑是另一个原语，两套正文来源并存时“谁赢”是歧义）；
- 守卫：`test/guards/description-mode-wiring.guard.test.ts` 全部**穿过注册面**（真 import dist、真调 `registerTool` 定义、真 `execute`、真 HTTP mock），断言落在**回读正文的逐字相等**上。

### 正文锚点外科编辑 descriptionEdits（#42）

`onedev_issue({action:"update", ref, descriptionEdits:[{oldText,newText}]})`——把 `edit` 工具的语义搬进 issue 正文。

- **每个 `oldText` 必须恰好命中一次**：`0 次` 或 `≥2 次` ⇒ `code: VALIDATION`，报出**命中次数**，并附**最近的锚点候选**（0 命中：按字符三元组 Dice 相似度给 top-3 行；≥2 命中：直接列出每处命中的行号与该行原文）。失败时**零写入**（全或无）。
- **所有 edits 对同一份原始正文匹配**（非增量应用）⇒ 命中区间重叠会被检出并拒（`重叠 splice 语义歧义`）。若改成“每改一条就在新文本上再匹配”，后续锚点会被前一条的产物污染——而那条逆命题恰好是守卫轴 1b 的判据（`alpha/beta` 夹具：增量应用会得到 `gamma\nbeta`，正确答案是 `beta\ngamma`）。
- **原子**：一次 `GET /issues/{id}`（正文唯一真相源）→ 全或无 splice → 一次 `POST /issues/{id}/description`。`matchOffsets` 统计**含重叠出现**的全部命中（`aaa` 在 `aaaa` 里算 2 次，非重叠计数会把歧义错算成唯一）。
- **与 `description` / `descriptionMode` 互斥**，且校验在**任何 REST 调用之前**（零请求就报错）。形状校验（空数组 / 非数组 / 空 `oldText` / `oldText===newText`）同样前置（非空数组里任何一项错 ⇒ 全批不写入）。
- **content-type 硬约束**：正文写入只走 `updateIssueDescription` 这一条通道（`application/json`）。工单记载的静默陷阱是 `text/plain` **返回 200 但完全不生效**（`descriptionRevisionCount` 纹丝不动、无任何报错）——所以守卫 mock **复刻了该陷阱**（非 json 的写入 200 但不落盘），并把判据钉在请求头 + 服务端存储正文的逐字相等上。
- 返回：常规 brief + `descriptionDeltas`（逐条 `anchor` / `matches` / `startLine` / `endLine` / `oldLength` / `newLength` / `deltaLength`）。
- 守卫：`test/guards/description-edits.guard.test.ts`（轴 1/1b/2/3 负控/4/5/5b/6/7/7b + 引擎算法面）。

### 工单模板 template（#81）

`onedev_issue({action:"template", templateKind, templateVars})`——**纯插件侧**渲染，**零 HTTP / 零凭据**。

- 为何不在服务端读：`IssueTemplate` 模型确实存在（`GlobalIssueSetting.issueTemplates`），但本实例 `~api` 面**没有任何端点把模板读出来** ⇒ 不猜端点、不造“以为拿到了”的假象，内置模板为唯一真相源。
- 内置 kind：`map`（wayfinder 五段式：`## Destination` / `## Notes` / `## Decisions so far` / `## Not yet specified` / `## Out of scope`）、`research`（`## Question` / `## Findings`）、`task`（`## Question` / `## Work` / `## Done when`）。
- 不带 `templateKind` ⇒ 返回模板目录（自省）；变量规则：未知变量名 / 必填缺失 ⇒ VALIDATION 并列出合法清单，可选变量缺失渲染为**可见**的 `<!-- TODO(name) -->`（不是空白）。
- `create` 不传 `description` 而传 `templateKind` ⇒ 正文**自动回填**（判据钉在 `POST /issues` 的 description 体上）；`description` 与 `templateKind` 同传、或 `templateVars` 无 `templateKind` ⇒ VALIDATION 且**零工单零请求**。
- 守卫：`test/guards/issue-templates.guard.test.ts`（含“从注册面删掉 `templateKind` ⇒ golden 差异点名它”的负控）。

### 全局 list 的 urlHint（R2 #15）

- 不带 project 的全局 list 会把每个 brief 的 urlHint 从 `"#N"` 补全为完整 `"path#N"`
  （内部用响应 projectId 建映射，仅多一次 projects.list）；引用工单请直接复制 urlHint，
  避免裸 `#N` 的跨项目歧义；
- 项目路径解析失败时降级为 `"#N"` 并在 `hint` 字段说明。

### claim 防竞争（R2 #12）

- claim 在写入前会再取一次 assignees 快照：若已被并发指派则拒绝写入并返回冲突
  （持有人 + 时间），绝不静默覆盖他人认领；OneDev 无服务端乐观锁可用，
  快照之后的残余竞态由写后回读校验兜底。

### 链接 spec 语义（#16）

- stock OneDev 仅内置两个 spec：`1="Sub Issues"/"Parent Issue"`（source=父侧，1:N）、`2="Related"`
  （对称）。没有 stock "Blocks(3)"；`specId>2` 为实例自定义 spec，真实 id/方向以
  [issue-tracker.md](./issue-tracker.md) 为准，相关失败信息会自动附此提示。
- **Blocks 方向性约定**：实例配置的 Blocks（如 spec 3）在 `onedev_ready` 过滤中为**方向性入边阻断 (directional incoming-only)**，建图严格遵循「blocker 恒置 source，blocked 恒置 target」；仅当当前 issue 作为 target 且 source 邻居未关闭时才阻塞，source 侧开放邻居不阻断自身。
- **Frontier 叶子工单保证**：`onedev_ready` 自动排除 wayfinder:map 根工单（标题含 `wayfinder:map`）以及拥有 spec 1 Sub Issues 子边的主工单，确保 frontier 仅包含可供开发者/代理认领施工的叶子工单。

### 构建日志语义（R3 补验 A）

- `onedev_builds action=logs` 走 `GET /streaming/build-logs/{buildId}`（OneDev 16.5.x
  源码 BuildLogStreamResource.java；BuildResource 无 `/{buildId}/log` 路由），插件把
  二进制帧流（`[int32 大端长度][payload]`，负长度=状态名、正长度=JSON 日志条目、
  0=keepalive）解帧为 `[status: X]` + 逐行文本；
- **不支持 offset/count 切片**：服务端对已结束构建一次性回全量日志，且只保留最后
  ~1000 条（`MAX_LOG_ENTRIES=1000`，反向读取）——超长日志头部被服务端截断，无客户端补救。

### close/reopen 状态名限制（R3 补验 B）

- close/reopen 的目标态固定为 stock 名 `Closed` / `Open`（GlobalIssueSetting.java
  默认 StateSpecs）；实例/项目**可自定义状态名**，此时操作会收到 HTTP 406
  （No applicable manual transition spec）；
- OneDev REST **无非 admin 的状态名查询端点**（唯一候选 `GET /settings/issue`
  需管理员权限），因此不做动态解析——失败文案会明确提示「实例可能自定义状态名」。

### Map Guard 地图守护（#34）

- **背景与痛点**：OneDev 服务端默认工作流规则会在所有子工单关闭时联动关闭父 Issue。当 Wayfinder 主地图下的最后一批决策/实施子工单执行 `close` 时，父级 `[wayfinder:map]` 会被服务端自动连带标记为 `Closed`，破坏了 Wayfinder 地图生命周期由人类显式管理的纪律。
- **自动防误关与复活**：`onedev_issues action=close` 在关闭目标工单后，自动检测被关闭工单是否有关联的 `specId: 1`（Sub Issues）父工单。若父工单标题符合 Wayfinder Map 规范（`/(?:^|\[|\b)wayfinder:\s*map(?:\b|\]|\s|$)/i`），且调用方请求的关闭列表中不含该 Map 自身，且此时父级 Map 处于 `Closed` 状态（被服务端工作流联动误关），`pi-onedev` 会自动执行一次幂等的 `reopen` 将其维持在 `Open` 状态，并在响应的 `hint` 中明确说明：
  `[Map Guard] 检测到父级地图 ${mapRef} 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态`。
- **显式允许关闭主地图**：若人类开发者或上层调度者确实需要终结/关闭主地图，可通过以下任意一种方式正常放行：
  1. 调用 `onedev_issues` 时显式传入 `closeMap: true`；
  2. 或在 `refs` 中直接包含该主地图的引用（如 `refs: ["my/proj#1"]`）。

### 凭据解析链（#10）

1. 显式 `account` 参数指定账号 → 有 `token` 直接用；否则 `vaultKey` 经
   `pi-vault-rust get <key>` 现取密钥（不落盘、不经配置文件持久化）；
2. 环境变量 `PI_ONEDEV_TOKEN`（可选 `PI_ONEDEV_SERVER`）→ 合成临时账号 `env`；
3. 配置文件 `defaultAccount` 指向的账号（同第 1 条规则）。README 不作基准，以
   `src/config.ts` + `src/vault.ts` + `src/tool-runtime.ts makeClient()` 为准。

### 验证插件健康

```bash
cd <项目目录>
npm run gate   # build → check → test 全绿即健康
```

测试中的 toolkit-guard 三断言盯防"包能否被 pi 正确加载"：
dist 可加载、pi.extensions 目标存在、exports 与 extensions 一致。

## 约定

- 工具实现拆到 `src/tools/`，注册面留在 `src/index.ts`；
- 新工具遵循单参 `registerTool({name,label,description,promptSnippet?,parameters,execute})`，
  `label` 必填，返回 TextResult 形状；
- 机密不写入任何文件：token 只存于 0600 配置文件或环境变量，vaultKey 密钥经 pi-vault-rust 现取即用；

### 统一单操作 brief（#5）

- issues 的 create/get/update/close/reopen 与 comments add 单操作均返回统一 brief：
  `{ref, number, id, state?, title?, urlHint, webUrl, oneLiner}`；batch 成功元素同构。
- 调用方拿到返回即可直接链式操作：`ref` 可直接传给 update/close/comment，无需二次查询。
- `oneLiner` 状态符号（唯一定义在 `src/format.ts statusSymbol()`）：🔵 Open、✅ Closed、
  🟣 Merged、❌ Rejected、⚪ 未知；变更态格式 `[ref 符号 from->to] 标题`。
- `webUrl` 为可点击绝对地址；旧字段全部保留（create `{id, hygiene?}` 等），只增不删。
- close/reopen 幂等（#6）：目标态已是当前态时返回 `noop: true` 成功简报（不发
  POST、comment 不投递）；批处理聚合中 noop 计入 succeeded；真异常沿用 #4 文案。

## 故障排查

| 症状 | 处置 |
| --- | --- |
| 加载后工具不出现 | 检查 `package.json` 的 `pi.extensions` 与 `exports` 是否一致；`npm run build` 是否产出了 dist |
| gate 红 | 先看 vitest 输出里 toolkit-guard 三断言哪条失败，按断言语义定位 |
