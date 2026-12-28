# onedev — Agent 操作手册（L3 懒加载）

> 本手册供 agent 在需要深入操作本插件时按需阅读。

## 能力总览

| 工具 | 触发场景 | 关键参数 |
| --- | --- | --- |
| `onedev_issue` | 工单生命周期 + 子母工单 + claim/link/search | 见 SPEC.md 与各工具 description |
| `onedev_comment` | 施工留痕（add/list/edit/delete） | 同上 |
| `onedev_frontier` | Wayfinder 就绪前沿探针（无 action 开关） | 同上 |
| `onedev_pull` | PR 读取面（无 action 开关） | 同上 |
| `onedev_build` | 构建面：状态 / 日志 / 等待 / 取消 / 重建 / 触发 + job 名发现 + 质量报告（`problems` / `tests`，无 action 开关） | 同上 |
| `onedev_plan` | iterations / projects / worklog / audit | 同上 |
| `onedev_meta` | 环境自检（`context`: whoami/health/config）/ 契约自省（`schema`） | 同上 |
| `onedev_attach` | 工单附件（上传 / 清单 / 下载落盘，无 action 开关） | 同上 |
| `onedev_migrate` | 工单/评论迁移（dry-run 计划 + confirm 闸门 apply，无 action 开关） | 同上 |
| `onedev_settings` | 分支保护读-改-写（dry-run 默认 + confirm + 环境门控 + 快照/回读，无 action 开关） | 同上 |

## 操作指引

### 工单引用解析（双空间回退 #4）

- 引用首选完整格式 `projectPath#number`；编号在该项目查不到时，扩展自动按**全局内部 id** 反查一次（create/get 响应里的 `id` 字段就是全局内部 id），命中同项目则换算真实编号继续执行，响应附 `resolvedBy: "id 97 -> demo-app#31"`
- 反查命中的工单若属于**另一个项目**，不会静默改写目标（防误改/误关），改报「疑似误用全局内部 id」并给出映射建议
- 裸 `#N`/裸数字且未给 project 时：先试内部 id 空间，否则列出携带该编号的候选项目（而非只教格式）
- 三类报错文案（格式非法 / 编号在该项目不存在 / 疑似误用内部 id）集中在 `src/errors.ts` 构造

### 工单引用与 project 参数（#11）

- `onedev_comment` 与 `onedev_issue`（`claim` / `link` / `search` 等 action）均有可选 `project` 参数（默认项目作用域）；
  裸引用（`"#12"` 或 `"12"`）**必须**配合 `project`，否则无法唯一定位；完整 `"projectPath#12"` 引用可省略。

### 分页语义（#18 / #39 / #40）

- `onedev_issue action=list` 单批 count 与调用方期望条数 `limit` 解耦（#39 / #40）：未传 `offset` 时客户端自动翻页拉满 `limit`（单批请求 count 限制在服务端上限 100，跨页无缝拼接）；
- **评论 list 的客户端窗口化（#83）**：服务端 `GET /issues/{id}/comments` **不接受** `offset`/`count`（IssueResource 无分页参数，#88 实测），返回**全量数组** ⇒ 窗口化只能在客户端做，**省的是上下文而不是带宽**（服务端仍回全量）。
  - `order`: `"asc"`（默认，最早在前，与旧行为逐条 id 相等）| `"desc"`（最新在前，直接读长命工单/地图的**尾部裁决**）；排序键是客户端建立的 `(date, id)` 升序全序（`date` 缺失/非法 ⇒ 排最前，`id` 兜底），`desc` 是它的**精确逆序**（#191）；
  - `offset`: 0-based 窗口起点，作用在 `order` 排序**之后**；超出总数 ⇒ 返回空集（**不**退化成从头重来）；
  - `limit`: 窗口大小，默认 50，客户端上限 `MAX_COMMENT_WINDOW=200`；超上限或非正整数 ⇒ `code: VALIDATION` **响亮报错**（绝不静默钳制）；
  - 返回形状：`{order, sort:"created", offset, limit, totalCount, returned, truncated, nextOffset, comments, hint?}`；评论项含 `revisionCount` / `edited`（`revisionCount > 0`，缺失按 0）。`truncated` 是**单一真相**：`truncated ⇔ returned < totalCount`（窗口没覆盖全部评论），此时 `hint` 给出续读 offset 与 `order:"desc"` 提示；`nextOffset` 为当前顺序下的下一窗口起点（`null`=该方向已无更多）。
- `onedev_issue` 的 `list` 参数显式暴露可选的 `offset` 参数（0-based）；传入 `offset` 时为**单页窗口**语义：只发一次 GET（offset+count），单页 count 依然安全钳制在 <= 100，超限时在响应 `hint` 字段说明；不做续页循环。
- **列表完整性契约（#112）**：所有列表类响应统一带 `{returned, truncated, nextOffset}`，判据的单一真相在 `src/list-envelope.ts`。
  - `onedev_issue list` 返回 `{returned, truncated, nextOffset, issues, hint?}`；**旧字段 `total` 已删**（它的值只是返回条数，冒充「一共有几条」）。
  - `onedev_pull` / `onedev_build` / `onedev_plan` 的项目级 `iterations` 返回 `{returned, truncated, nextOffset, <items>}`（此前是裸数组）。
  - `totalCount` 只在**总数廉价可知**的面出现（服务端回全量数组：评论窗口、工单所属迭代）；拿不到就**省略**，绝不拿返回条数冒充。
  - `truncated` ⇔ `nextOffset !== null` 恒成立：`false` = 已证明覆盖全集；`true` = 未证明（无总数时按「是否见过短页」判定，单页窗口下满窗口一律保守置真）。
- **`getPaged` 的 `batch.length < count ⇒ break` 是正确判据**（短页 ⇔ 服务端已经没有更多），不是「满页被钳制」的截断缺陷（`#97` 的勘误已撤回错误结论）：不要为「多问一次」给它加存在性探针。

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

### 评论锚点编辑 edits（#193）

`onedev_comment({action:"edit", ref, commentId, edits:[{oldText,newText}]})`——把 descriptionEdits 的判据搬进评论正文，并由 `src/anchor-edits.ts` 与工单正文**共用唯一实现**（`src/comments/edit.ts` 适配器；`src/anchor-candidates.ts` 打分，Dice 相似度给 top-3 候选行）。

- **与 `content` 互斥**（同传 / 空数组 / 空锚点 / `oldText===newText` / 空正文 / 最终正文 > 100,000 字符 ⇒ 预检 `VALIDATION`，零写入——服务端 `EntityComment.setContent` 超限会静默 abbreviate）。
- **每个 `oldText` 恰好命中一次**：0 次 / ≥2 次（重叠出现也算）⇒ `VALIDATION`，报命中次数 + 行号候选；所有 edits 对**原评论正文**匹配（非增量），命中区间重叠 ⇒ 拒绝并点名区间；**原子**：一次 GET → 全或无 splice → 一次 POST。
- **行尾空白是唯一宽容项**（不做 NFKC / 引号 / 破折号映射），命中方式在 `deltas[].matchedBy` 里可见，锚点外字节逐字不变。
- **`revisionCount` 三用**：初读基线 / POST 前重读守卫（并发变更 ⇒ `VALIDATION`、`applied:"no"`、零写入）/ 写后 +1 效果证明；写后未 +1 ⇒ `applied:"unknown"` 且**不写更正评论**。
- 失败信封带机器可读 `details.applied` ∈ `no | compensated | uncompensated | unknown`（`uncompensated` / `unknown` ⇒ 禁止重放）；更正评论失败时回滚补偿，`applied:"compensated"`。
- 更正评论含 `## 【更正】` + 逐条 `### 变更` + 新文 sha256；`edits` 接受数组 / 单对象 / JSON 字符串形态。
- 守卫：`test/anchor-edits.test.ts`（判据算法 10 例）+ `test/guards/comment-edit.guard.test.ts`（E1–E11；含 E9b 长度预检）+ `test/guards/comments-lifecycle-compensation.guard.test.ts`（补偿）+ `test/guards/description-edits.guard.test.ts`（共享判据回归 15 例）。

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
- **Blocks 方向性约定**：实例配置的 Blocks（如 spec 3）在 `onedev_frontier` 过滤中为**方向性入边阻断 (directional incoming-only)**，建图严格遵循「blocker 恒置 source，blocked 恒置 target」；仅当当前 issue 作为 target 且 source 邻居未关闭时才阻塞，source 侧开放邻居不阻断自身。
- **Frontier 叶子工单保证**：`onedev_frontier` 自动排除地图根工单——判据是**字段**且**只有一条**子句（`not ("Type" is "map")`，下推给服务端；pi-onedev#155 起旧标签兑底已删）——以及拥有 spec 1 Sub Issues 子边的主工单，确保 frontier 仅包含可供开发者/代理认领施工的叶子工单。

### 构建日志语义（R3 补验 A）

- `onedev_build`（`buildId` + `buildLogs:true`）走 `GET /streaming/build-logs/{buildId}`（OneDev 16.5.x
  源码 BuildLogStreamResource.java；BuildResource 无 `/{buildId}/log` 路由），插件把
  二进制帧流（`[int32 大端长度][payload]`，负长度=状态名、正长度=JSON 日志条目、
  0=keepalive）解帧为 `[status: X]` + 逐行文本；
- **不支持 offset/count 切片**：服务端对已结束构建一次性回全量日志，且只保留最后
  ~1000 条（`MAX_LOG_ENTRIES=1000`，反向读取）——超长日志头部被服务端截断，无客户端补救。
- **projectPath 反查（pi-onedev#259）**：`GET /builds` 行只带 `projectId`（无 `projectPath`）；插件按 distinct projectId 调 `GET /projects/{id}` 反查填 `briefBuild.projectPath`，单次调用内去重、不跨调用缓存。
- **job 名发现（pi-onedev#260）**：`jobs:{project, ref?}` → `GET /repositories/{id}/files`（base64 解码）→ `POST /tod/check-build-spec?project=<path>` 规范化 → 扫 `jobs[].name`；ref 缺省用 `GET /repositories/{id}/default-branch`；无 `.onedev-buildspec.yml` ⇒ `NOT_FOUND`；与 buildId/buildLogs/query/limit 同传 ⇒ 零 HTTP `VALIDATION`。

### 构建触发语义（#253 / #264）

- `onedev_build({trigger:{…}})` 走 `POST /job-runs`（**不暴露** `/trigger-job`：accessToken 在 query string）：
  - 带 `pullRequestId` ⇒ `@type: "JobRunOnPullRequest"`（PR merge preview 构建，wire 仅 pullRequestId + jobName + params + reason）；
  - 否则 ⇒ `@type: "JobRunOnCommit"`：`project` 传 flat projectPath，内部 `GET /projects/ids/{path}` 换 `projectId`；`ref` 必填并规范化（`main` → `refs/heads/main`，tag 传 `refs/tags/<name>`）；`commit` 可选，缺省按 `GET /repositories/{projectId}/branches/{branch}` 或 `/tags/{tag}` 反查 `commitHash`；`job` 必填；
  - `reason` 可选，默认 `"agent trigger"`（服务端 `@NotEmpty`）；`params` 只收 `Record<string, string[]>`（缺省 `{}`，裸字符串/非数组零 HTTP `VALIDATION`）；
  - 返回 `{buildId}`；`trigger` 与既有形状（`buildId` / `buildLogs` / `query` / `limit`）同传 ⇒ 零 HTTP `VALIDATION`；空调用仍=列表。

### 构建 wait / cancel / rebuild 子形状（#265；决议 #254/#257）

- 取值子形状（单动作叶无 `action`）：`buildLogs:true` / `wait:true` / `cancel:true` / `rebuild:true` 一次只许命中一个；
  多形状同传、`wait/cancel/rebuild` 缺 `buildId`、`waitTimeoutSec` 越界均**零 HTTP** `VALIDATION`；
  列表键 `query`/`limit` 只用于列表形状（空调用），与任何非列表形状（`buildId` 单条 / `buildLogs` / `wait` / `cancel` / `rebuild` 等）同传 ⇒ **零 HTTP** `VALIDATION` 并点名冲突键；
- `wait:true`（+`waitTimeoutSec` 默认 300、上限 1800）：`GET /streaming/build-logs/{id}` 阻塞到最终 status 帧，
  正常返回 `{status, timedOut, waitedSec}`（不内嵌日志）；终态（含 `CANCELLED`/`TIMED_OUT`/`FAILED`）正常返回；
  超时是正常返回（`timedOut:true` + 当前 status）；流在终态帧前断掉 ⇒ `UPSTREAM`；
  **只按增量帧头读 status 帧、跳过正长度日志条目字节**（`request.statusStream`，见终态即返回并取消正文），
  因此 verbose 构建 >8MiB 日志不会撞 UDS 8MiB 二进制帧上限、也不解析/回传日志正文；
- `cancel:true`：先 `GET /builds/{id}` —— 已 finished ⇒ `{canceled:false, status}`（不发 DELETE）；
  未完成 ⇒ `DELETE /job-runs/{id}` 后 `{canceled:true}`（取消异步，不等终态；要确认再 `wait:true`）；
- `rebuild:true`（+`reason` 默认 `agent rebuild`）：`POST /job-runs/rebuild`（`JobRerun{buildId, reason}`）
  原地重跑同一 build（id/number 不变、submitSequence+1），返回 `{buildId}`；
- **不做 cancel-before-run**（不引入隐式取消）；需要时调用方两步组合：查询 running 构建 → `cancel:true`。

### 构建质量报告读面（#255 / #266）

- 形状：`{buildId, problems:{reportName, severityLevel?}}` → `GET /tod/get-build-code-problems`；
  `{buildId, tests:{reportName, artifactPath?}}` → `GET /tod/get-build-unit-test-report`；
  两端点只收 `buildId`，由工具链 `GET /builds/{id}`（`number`+`projectId`）→ `GET /projects/{projectId}`（`path`）
  推导 `currentProject=<path>`、`reference=<path>#<number>`；
- `severityLevel` 默认 `LOW`（= 全量），可选 `CRITICAL`/`HIGH`/`MEDIUM`/`LOW`（`HIGH` 得到 `CRITICAL`+`HIGH`，
  服务端按 `severity.ordinal() <= 传入` 过滤）；非法值零 HTTP `VALIDATION`；
- `problems`/`tests` 与既有形状（`buildLogs:true` 等）及列表形状键（`query`/`limit`）同传互斥 ⇒ 零 HTTP `VALIDATION` 并点名冲突键；
  缺 `buildId` / `reportName` 同样前置拒；空调用仍为列表、`buildId` 无开关仍为单条；
- 输出原样透传服务端结构（问题对象数组字段不裁；单测报告 `{hasTestCaseDuration, testSuites, testCases}` 不摘要）；
- `/tod` 是 tod CLI 网关（非稳定 REST 契约）：失败原样透传服务端状态码 + 消息；路由纯文本裸 404/405 附 hint
  「`/tod` 端点不可用（OneDev 可能升级移除）」（受控匹配，HTML 404 不误判）；首期不包 `/tod/get-previous-successful-similar-build`；
- `tests.artifactPath` 提供时 OneDev 回 StreamingOutput 附件（任意 MIME，非 JSON 报告）：本读面按 UTF-8 文本原样返回字符串，
  **仅支持文本附件**（JUnit XML/JSON/纯文本）；二进制附件会被 UTF-8 解码替换字符破坏，需二进制请走专用落盘下载面。

### close/reopen 状态名限制（R3 补验 B）

- close/reopen 的目标态固定为 stock 名 `Closed` / `Open`（GlobalIssueSetting.java
  默认 StateSpecs）；实例/项目**可自定义状态名**，此时操作会收到 HTTP 406
  （No applicable manual transition spec）；
- OneDev REST **无非 admin 的状态名查询端点**（唯一候选 `GET /settings/issue`
  需管理员权限），因此不做动态解析——失败文案会明确提示「实例可能自定义状态名」。

### Map Guard 地图守护（#34）

- **背景与痛点**：OneDev 服务端默认工作流规则会在所有子工单关闭时联动关闭父 Issue。当 Wayfinder 主地图下的最后一批决策/实施子工单执行 `close` 时，父级主地图会被服务端自动连带标记为 `Closed`，破坏了 Wayfinder 地图生命周期由人类显式管理的纪律。
- **自动防误关与复活**：`onedev_issue action=close` 在关闭目标工单后，自动检测被关闭工单是否有关联的 `specId: 1`（Sub Issues）父工单。**地图身份只看字段、不看标题**（pi-onedev#153 → #155）：父工单的 `Type` 含 `map`（实例已把 `Type` 改为**多值** `ChoiceField`，`is` 在多值字段上是**成员判定**）——`Type` 是**唯一**承载（旧的复合标签字段已退役，不再有兑底分支）。若判为地图，且调用方请求的关闭列表中不含该 Map 自身，且此时父级 Map 处于 `Closed` 状态（被服务端工作流联动误关），`pi-onedev` 会自动执行一次幂等的 `reopen` 将其维持在 `Open` 状态，并在响应的 `hint` 中明确说明：
  `[Map Guard] 检测到父级地图 ${mapRef} 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态`。
- **显式允许关闭主地图**：若人类开发者或上层调度者确实需要终结/关闭主地图，可通过以下任意一种方式正常放行：
  1. 调用 `onedev_issue` 时显式传入 `closeMap: true`；
  2. 或在 `refs` 中直接包含该主地图的引用（如 `refs: ["my/proj#1"]`）。

### 凭据解析链（#10）

1. 显式 `account` 参数指定账号 → 有 `token` 直接用；否则 `vaultKey` 经
   `vault get <key>` 现取密钥（不落盘、不经配置文件持久化）；
2. 环境变量 `PI_ONEDEV_TOKEN`（可选 `PI_ONEDEV_SERVER`）→ 合成临时账号 `env`；
3. 配置文件 `defaultAccount` 指向的账号（同第 1 条规则）。README 不作基准，以
   `src/config.ts` + `src/vault.ts` + `src/tool-runtime.ts makeClient()` 为准。

### 证据链面：附件上传/回取与审计追溯（#64 / #192 移植）

`onedev_attach` 是**单动作叶（无 `action` 开关）**，子形状由取值表达（同 `onedev_build`）：
`{ref}` ⇒ list、`{ref, attachmentPath, attachmentName?}` ⇒ upload、`{attachmentUrl, outputPath, overwrite?}` ⇒ download；
upload 键与 download 键混用 ⇒ 零请求 `VALIDATION`。

- `onedev_attach({ref})` ⇒ **回取清单**（#192）：只扫正文 + 评论里的 `/~downloads/` 引用（`coverage: "markdown-referenced"`、`maybeUnlisted: true`）；
  回 `{ref, number, id, projectId, attachmentGroup, coverage, maybeUnlisted, attachments:[{name,url,absoluteUrl,referencedBy}], invalidRefs, total, scanned}`；不发下载请求。
- `onedev_attach({attachmentUrl, outputPath, overwrite?})` ⇒ **下载落盘**（#192）：同源 + 路径白名单（`src/runtime/download-path.ts`）零请求拒非法 URL；
  默认不覆盖（已存在 ⇒ VALIDATION 且零下载）；64 MiB 预检 + 写入中计数 + sha256；临时文件成功/失败都清理；
  回 `{path, bytes, contentType, sha256, url, absoluteUrl, fileName, overwritten}`。
- `onedev_attach({ref, attachmentPath, attachmentName?})` ⇒ **上传**（#64）：走 `POST /issues/{id}/attachments/{name}`，
  `content-type: application/octet-stream`，实体体是**文件原始字节**（不 base64、不 JSON 包装）；响应是**裸文本 URL**
  `/~downloads/projects/{projectId}/attachments/{uuid}/{name}`。返回 `{url, absoluteUrl, markdown, bytes, attachmentName}`：
  - `url` 是站点相对路径，可直接写进 markdown/评论：`![gate](返回的 url)`；
  - `attachmentName` 取自**响应 URL**（服务端同名会改写为 `name_2.ext`）；
  - 文件名不得含 `/ \ ..` 与控制字符（前置校验，零请求拒绝）；
  - 客户端护栏 64MB，实例真实上限由 `performanceSetting.maxUploadFileSize` 决定（无公开只读端点）。
- `onedev_plan({action:"audit", ref, auditOrder?, limit?, offset?})`：读 `GET /issues/{id}/changes`，按时间归一：
  - 每条 `{id, at, userId, kind, summary, unknown, detail?}`；`kind` 由 `@type` 派生（`IssueStateChangeData` → `state_change`）；
  - **正文类变更只报字符数**（`detail.oldChars/newChars`）——原样回吐就等于把整篇正文倒进上下文；
  - 未知 `@type` ⇒ `unknown:true` + 字段名清单（服务器加新类型时看得见，不是静默空话）；
  - 窗口语义与评论窗口一致：`truncated ⇔ returned < totalCount`（不代表"后面还有"），`nextOffset` 只在有下一条时非 null。

### 工时面：排期 / 预估 / 消耗流水（#65）

`onedev_plan` 的 `iterations` / `worklog` 两个 action：

- `iterations`：子动作 `list`（工单所属迭代，`ref`）| `get`（`iterationId`）| `schedule`（`ref`+`iterationIds`）| `unschedule`（`ref`）。
  排期端点实体体是 **`List<Long>` 数组本体**（不是 `{iterationIds:[...]}`），`unschedule` 即发 `[]`。
- `worklog`：子动作 `list`（读流水，含 `totalMinutes`）| `log`（`minutes`>0，可带 `note`）| `estimate`（`minutes`，`0`=清空）。
  - `log` 发 `POST /issue-works`，体是**扁平 FK** `{issueId, userId, minutes, note}`（`@ManyToOne` 被 Hibernate introspector 改名；嵌套 `{issue:{id}}` 会 400 `Unrecognized field "issue"`）；`date` 是 READ_ONLY（服务端打时间）；
  - `estimate` 发 `POST /issues/{id}/own-estimated-time`，体是**裸 JSON 整数**（`120`，不是 `{"minutes":120}`）。
- **406 是能力缺口，不是失败**：无订阅实例回 `An active subscription is required`，项目未开关回 `Time tracking needs to be enabled`，
  插件统一翻成 `{ok:false, diagnosis:"unavailable", httpStatus:406, missing:["subscription"|"project-time-tracking"], hint}`；
  403（真无权限）仍然走错误信封 `code:"AUTH"`。`GET /issues/{id}/works` **不查订阅** ⇒ "读得到、写不了"是这类实例的常态。

### 契约自省与权限分层（#73）

`onedev_meta({action:"schema", schemaAction})`：

| schemaAction | 端点 | 权限 |
| --- | --- | --- |
| `fields` | `/tod/get-valid-issue-fields`（+ 尽力 `/settings/issue` 补结构化枚举） | 登录 |
| `links` | `/tod/get-valid-issue-links` | 登录 |
| `query` | `/tod/get-issue-query-description` | 登录 |
| `commit-rules` | `/tod/get-commit-message-requirement?project&branch` | 登录 + `canWriteCode` |
| `issue-settings` | `/settings/issue` | **管理员** |
| `all` | 上面全部 + 能力矩阵 | 混合 |

- `/tod` 的字段枚举只躺在 `description` 散文里（`Expects one of: A, B`），结构化值与色值只在 `/settings/issue.fieldSpecs[].choiceProvider.choices[]`；
  插件回 `choicesSource: "issue-setting"`（带色值）| `"description"`（仅值，无色值）| `null`，并在 `enrichment` 里报那一步的 `diagnosis`。**无权限不会让主数据失败**。
- `query` 实测原文 10.9KB（HTML 转义）⇒ 默认只回 4000 字符，`maxChars` 上限 20000，`totalChars/returnedChars/truncated` 三者自洽。
- `commit-rules` 未配置时服务端回 null ⇒ `applies:false`（不是"空字符串要求"）；`branch` 必须显式给（项目 wire 不暴露 `defaultBranch`）。
- `all` 回 `{matrix, sections}`：每个端点一条 `{label, endpoint, diagnosis, httpStatus}`，诊断枚举闭集为
  `ok | auth | forbidden | not-found | unavailable | drift | error`——**403（无权限）与 404（端点不存在）与 406（能力未启用）互不冒充**，
  2xx 但形状不符记 `drift`（2xx 不等于契约成立）。

### 验证插件健康

```bash
cd <项目目录>
npm run gate   # build → check → test 全绿即健康
```

测试中的 toolkit-guard 三断言盯防"包能否被 pi 正确加载"：
dist 可加载、pi.extensions 目标存在、exports 与 extensions 一致。

### 工具面 golden 的重锚（#111）

`test/support/tool-surface-golden.json` 是逐字段全等快照（10 个 `onedev_*` 的
name/label/description/promptSnippet/parameters/executeArity/executeDigest）。**改了注册面就必须重锚**，
而重锚**只能**跑生成器：

```bash
npm run gen:golden   # scripts/gen-tool-surface-golden.mjs
```

- **禁止手工编辑 golden**：手工改错不会报错 —— 它把基线挪到一个错误值，守卫对着错误基线**永远绿**（这就是 #111 的立项理由）。
- 生成器走 **Vite 的 SSR 变换**采集（与守卫同一条管线）；裸 `node` 取到的 `executeDigest` 是**另一组值**——这正是它不自己 fork 采集逻辑的原因。
- 四条不变式：① 干净树跑一次逐字节不变；② 除 golden 自身外任何未提交改动 ⇒ 拒跑并点名路径；③ 改坏一个 digest ⇒ 守卫只红那一处，跑脚本后 `git diff --numstat` 恰好 `1/1`；④ 生成器**不是门禁腿**（`gate.sh` 任何腿都不调用它 —— 门禁自动改基线比手工改更危险）。
- 因此工作流被固定为：**先提交源码 → 重锚 golden → 单独提交 golden**。

### 真服务端 live smoke（#114）

`npm run smoke:live`([scripts/smoke-live.mjs](../../scripts/smoke-live.mjs))把「地图 `#84` 收口前那次
一次性验证」固化成**可重放证据**：对真 OneDev 实例跑 14 条轴，验的是**库层对真服务端的行为**
（不是工具注册面 —— 那是 golden 守卫的活）。

- **不是门禁腿**：它要真服务端 + vault，CI 里必然 flaky；`gate.sh` 任何腿都不调用它（`#111` 轴④同理）。人工 / 评审时手跑。
- **凭据只走 vault 通道**（与 `pagination-live` 守卫同一条路：`resolveAccount` + `resolveCredential`），输出里不含 secret。
- **脏 `dist` 拒绝**：复用 `gen:golden` 的 `preflight()` 判据（`NO_BUILD` / `STALE_DIST`），拒绝时 `SMOKE: REFUSED[STALE_DIST]` + exit 2 —— 用旧 build 验新代码是最隐蔽的假绿。
- **写操作只有「建探针票 + 立即删除」，且只删自己建的 id**：探针标题形如 `PROBE-<run-token>-<purpose>`（`run-id` 会打印在首行），`try/finally` 保证断言失败也清理。删除白名单是进程内的 `created` id 集合，收尾再用不得式 `deleted ⊆ created` 钉死。
  - 🔴 **禁止按标题前缀删**（2026-10-26 事故）：首版拿 `"Title" contains "PROBE-"` 的项目级扫描结果直接删，删掉了一个**并行验收会话**的探针票 `#117`；那次删除既毁灭了对方证据，又差点让对方「零残留」断言以影子绑定方式变绿。前缀检索现在只允许用于**报告**（`SMOKE NOTE`），残留轴只统计本轮 `run-token`。
  - 脚本每轮还会自建一张 `PROBE-FOREIGN-guard-*` 模拟「并行会话的票」，全程在场，并在删完自己的票之后断言它**仍在**（无广播删除负控）。
- **不硬编码外盘数据**（`#44`）：期望值只有两类 —— 代码常量（`MINIMAL_KEYS` / `PROBE_PREFIX` / 页大小）或**从已取回的数据集推导**（`order:"desc"` 首条 id == 全量列表最大 id；子树节点数 == 同票 `sub_issues_summary.total`）。被测主体同样由数据推导：地图 = 项目内 `"Type" is "map"` 且子票最多的票，评论窗口主体 = 首页 `commentCount` 最大的票。
- **退出码契约**：`0` 全绿 / `1` 有轴 FAIL / `2` 前置拒绝（dist 陈旧或缺失、无凭据、实例不可达、项目不存在、项目内无开放地图、参数误用）。
- `frontier` 的请求预算由**实测计数**证明（`ready-pushdown` / `ready-blocking-filter` 两条守卫断言地图锚定路径恒 **2** 次 list —— 前沿 + 容器探测 —— 且与候选票数 N 无关；`frontier-recursion` 守卫断言 `2 × (1 + containersScanned)`），不靠读代码。

## 约定

- 工具实现拆到 `src/tools/`，注册面留在 `src/index.ts`；
- 新工具遵循单参 `registerTool({name,label,description,promptSnippet?,parameters,execute})`，
  `label` 必填，返回 TextResult 形状；
- 机密不写入任何文件：token 只存于 0600 配置文件或环境变量，vaultKey 密钥经 vault 现取即用；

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

### 分支保护读-改-写 onedev_settings（#267）

`onedev_settings({project, branch, jobNames?, requireStrictBuilds?, dryRun?, confirm?, snapshot?})` 是第 10 叶，**无 action 开关**：

- `GET /projects/{projectId}/setting` 读整包 setting；只 splice `branchProtections` 内 `branches` 含目标 pattern 条目的 `jobNames` 与 `requireStrictBuilds`（其余字段/其它保护原样回传），无匹配则新建 `enabled:true` 条目；`POST` 同路径整包覆盖。
- 三层闸门：`dryRun:true` 默认只读并返回 `snapshot` 指纹 → `dryRun:false` 需 `confirm` 精确匹配 `project:branch` → 环境门控 `PI_ONEDEV_ALLOW_SETTINGS_WRITE=1`（默认关闭）；不匹配/关闭 ⇒ `VALIDATION` 零写入（在 `makeClient` 之前）。
- apply 必须带 `snapshot`：重新 GET 的指纹与 dryRun 快照不同 ⇒ `CONFLICT` 零 POST；POST 后回读校验不一致 ⇒ `CONFLICT`。403→`AUTH`、400→`VALIDATION` 且透传 validator 属性路径、404→`NOT_FOUND`。
- 守卫：`test/guards/settings-write.guard.test.ts`（mock server 的 GET→POST→回读序列）+ `test/settings-tool-contract.test.ts`（纯函数闸门/快照）。

### 工单/评论迁移 onedev_migrate（#195/#196/#243 移植）

`onedev_migrate({scope, refs, ...})` 是第 9 叶，**无 action 开关**：

- **`dryRun:true`（默认）**：只读计划（`plan`/`refs`/`provenance` 模块**零 POST/PUT/DELETE**，守卫 `test/guards/migrate-dry-run.guard.test.ts` 以 AST 扫描钉死）；报告分节 `fields/states/links/comments/attachments/refs/scheduling/degradations/blockers/idempotency/writes{performed:0,planned}`。
- **`dryRun:false`**：必须 `confirm` 与解析出的目标**精确相等**（issue = `targetProject`，comment = `targetRef`）；缺/错 ⇒ `VALIDATION` 且零写入。
- **issue scope**：`mode: "copy"`（默认）| `"relocate"`（复制后关源单 + 指针评论，**永不删除源单**）；`includeAttachments` 默认 true；引用改写：集合内 `#N` 改写为新号，集合外/类型化引用限定为 `{project}#{N}`，代码围栏/链接目标不改，绝不留裸 `#N`；marker `<!-- pi-onedev:migrated-from:{project}#{number}:{sha8} -->` 幂等（同号不同 sha8 ⇒ `CONFLICT` 拒绝覆盖）；写入顺序：读快照 → 幂等预检 → 建单（含迭代排期/预估工时）→ 附件 → 引用改写 → 评论（`(date,id)` 升序）→ 链接（同 `(source,target,specId)` 已有边跳过）→ 状态一次 → provenance → relocate；单个附件失败记 `attachmentFailures` 不中断（`status:"partial"`）。
- **comment scope**：`refs` 恰一条源工单，`commentIds` 必填；marker `<!-- pi-onedev:migrated-comment-from:{ref}:{id} -->` 命中即跳过；`deleteSource:true` 即复制后硬删源评论（无环境门）；`tombstone` 默认 `false`，仅 `tombstone:true`（必须配 `deleteSource:true`，否则 VALIDATION）时先写墓碑评论（含被删 id/作者/时间，不含原文）再硬删。
- 半迁移信封：`details.partial` 点名 `failedStep / completedSteps / pendingSteps / resume{marker,targetRef}`。
- 守卫：`test/guards/migrate-dry-run.guard.test.ts`（读写域 AST 闭包）+ `test/migrate-{plan,apply-issue,comment-move,provenance,refs,tool-contract}.test.ts`。
