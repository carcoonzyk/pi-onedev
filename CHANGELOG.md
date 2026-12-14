# Changelog

本仓库遵循 [Keep a Changelog](https://keepachangelog.com/) 格式；
版本号通过手动编辑此处 + 打 tag 发布（单包仓库，不引入 changesets）。

## [vNext-unreleased]

wayfinder「pi-onedev vNext」决议实施（契约 A–H）：

### Added

- `onedev_frontier` **递归下潜**（pi-onedev#221）：修前只扫地图**直接子票**，于是「地图 → 容器票 → 叶子票」两层结构下**全部就绪叶子被静默漏掉**（`readyCount:0`，与「地图真的没活了」不可区分 —— 假绿级缺陷；实测 `pi-lens#17`/`#18`/`#23`）。新增 `depth`（省略 = 1，修前语义；正整数 = 层数；`"all"` = 递归到底，容器预算 `MAX_FRONTIER_CONTAINERS` 熔断），**每一层仍走同一套四条过滤**（非终态 / 未指派 / 叶子 / 无开放阻塞链，谓词与首层逐字节相同，禁第二份实现）。**非递归时若锚点下还有容器票，载荷必给 `nestedContainers`（ref/title/state）+ `note` 明说「其下子票未扫描」**，绝不返回看着像空图的空集；边界与预算耗尽同样逐条点名（不静默截断）。请求预算从「恒 1」改为**常量 2**（前沿 1 + 容器探测 1）—— 容器探测是结构轴 `has any "Sub Issues"`，而叶子性只是判定不是投影，行载荷里没有字段能区分叶子与容器；递归时每容器 +2，**只随容器数增长、不随票数增长**（per-candidate 扫边仍是零）。`Sub Issues` 是 **1:N**（同一张票不能同时挂两级，服务端 `HTTP 400 … not multiple`），故「双挂绕过」不成立。整项目扫描（无 `mapRef`）下 `depth` 是无操作（那条 query 无父级谓词，本已覆盖全部层级），并在 `note` 里说明
- 结构化错误信封（F/A）：所有工具错误出口统一为 `{status:"error", code, message, hint?}`（不再是裸字符串）；`OneDevError` 新增 `code?: ErrorCode` 与 `hint?` 字段，导出 `ErrorCode` 联合类型（AUTH/NOT_FOUND/REF_AMBIGUOUS/VALIDATION/STATE_TRANSITION/CONFLICT/WIRE_HYGIENE/UPSTREAM/CANCELLED/UNKNOWN）；`translateError` 管线按状态映射 code（**唯一判据**：`src/runtime/error-code.ts` —— 401/403→AUTH、404→NOT_FOUND、400/422→VALIDATION、406→STATE_TRANSITION、409→CONFLICT、408/429/≥500→UPSTREAM、其余含 undefined→UNKNOWN），中文翻译行为不变
- 取消不再塌缩成 `UNKNOWN`（pi-onedev#181）：`ErrorCode` 增补第十个成员 `CANCELLED`（信封仍是 `{status,code,message,hint?}`），翻译层改为**原地翻译** `translateInPlace` / `rethrowTranslated`——**不重建**错误对象，只把翻译后的文案 / `translated` 标记 / `hint` 挂回同一引用；`status` / `code` / `cause` 在 `OneDevError` 上是 `readonly`，于是"翻译后重抛"**物理上不可能**丢病因（此前 `onedev_comment add` / `onedev_issue create` / `onedev_act worklog|audit` 上按 Esc 与真实未知错误在信封唯一可分支字段上不可区分；`DAEMON_DISCONNECTED` 仍落 `UPSTREAM`：传输失败，语义不同）。同批删掉 r2–r4 的 rethrow census（`test/support/rethrow-census.ts`）：它守的失败模式已不存在，而"按名字识别 wrapper / 污点传播"的静态判据每轮都能被新写法与别名绕过（r4 实测：两个新文件即让 8 passed / 15 skipped 全绿）
- 状态→code 统一映射的**分类回归纠正**（pi-onedev#181 轮 3 / review P1-2）：合并两套映射时不得顺带改写既有答案 —— `422` 恢复为 `VALIDATION`（服务端校验拒绝，如 `count > MAX_PAGE_SIZE`）、`408`/`429` 恢复为 `UPSTREAM`（传输超时 / 限流；尊重 `Retry-After` 的重试仍在 daemon 内完成）。三者此前落在新映射的 `default` 分支成为 `UNKNOWN`，等于让"参数不合法"与"被限流"在信封上退化成"未知失败"；`test/protocol-codec.test.ts` 已逐条钉住。同批：翻译层保留源错误的 `hint`（诊断提示不再因翻译蒸发），并保留可选**文案装饰**入口——只许追加文案 / 覆写 hint；**没有** `code` 覆写口（信封 code 是病因的函数，见 `src/errors.ts` 的 `TranslatedErrorDecoration`）
- 发送前腐蚀断言（B）：`request()` 对 string 体做二次 JSON 编码检测（起始引号 + 字面 `\n` 序列），命中即拒发并抛 WIRE_HYGIENE 错误附修复提示；正常 markdown 与对象体不受影响
- 配置项 closedStates/reopenState（C，types/config）：默认 `["Closed"]`/`"Open"`，非空字符串数组/字符串校验，loadConfig 阶段 fail-fast
- close 批量破坏式（D.2）：`closeIssue(cli, refs:string[])` 返回傻瓜化聚合 `{total, succeeded, failed, results}`——成功项=OpBrief（含幂等 noop，计入 succeeded）、失败项=`{ref, code?, message}`；部分失败不中断其余
- transition 406 候选状态名提示（D.1/D.5）：目标态被服务端拒绝时抛 STATE_TRANSITION 错误，hint 列出候选状态名（stock 四态 Open/Closed/Released/Discarded + config closedStates/reopenState）；CUSTOM_STATE_HINT 升级为 `customStateHintText(candidates)`
- update descriptionMode（D.4）：`"replace"`(默认)|`"append"`；append 先 GET 当前描述再拼接写回（读改写，非原子，JSDoc 明示并发编辑可能丢失）
- update `descriptionMode` **工具层接线**（pi-onedev#92）：`onedev_issue` parameters 补 `descriptionMode: "replace"|"append"` 并透传到 `updateIssue()` —— 此前 ops 层已实现但工具面不可达，用户唯一可达路径是整篇覆盖；同时补两处前置校验（任何 REST 调用之前，故正文逐字不变）：`descriptionMode:"append"` 无 `description` ⇒ VALIDATION 报错；`description` 与 #42 的 `descriptionEdits` 同传 ⇒ VALIDATION 报错（互斥挂点）
- 列表完整性契约 `{returned, truncated, nextOffset}`（pi-onedev#112）：`onedev_issue list` 的 `total`（值只是**返回条数**，冒充「一共有几条」）与 `onedev_act` 的 `pulls`/`builds`/`iterations`（此前是**裸数组**、零完整性告知）全部收敛到同一个投影——判据的单一真相在新模块 `src/list-envelope.ts`，与 `#83` 的评论窗口、`#90` 的子票树口径对齐。调用方不必再靠数长度猜「这是不是全集」（本轮已被骗过两次：`count=50` 的满页当成服务端截断；两组各 50 条当成「完美互补」）。`totalCount` 只在**总数廉价可知**的面出现（服务端回全量数组：评论窗口、工单所属迭代），拿不到就**省略**，绝不拿返回条数冒充
- 迭代列表可达性（pi-onedev#112 一并打通）：`onedev_act({action:"iterations"})` 只给 `project` 不给 `ref` 时此前恒报 `iterations get requires iterationId`（`project` 一路被 `get` 抢先吃掉），于是项目级迭代列表**没有任何工具可达路径**、列表完整性这一面无法验收；现按 issue-tracker.md 早已承诺的语义落到项目级列表
- golden 快照生成器 `npm run gen:golden`（pi-onedev#111）：`test/support/tool-surface-golden.json` 的**唯一**写入口 —— 真 import `dist/index.js`、复用 `test/support/tool-surface-snapshot.ts` 的 `collectToolSurface`、在 **Vite 的 SSR 变换**里采集（与守卫同一条管线：裸 `node` 的 `executeDigest` 是另一组值，实测 4 条全不等），再经 biome（配置钉死在本仓 `biome.json`）确定性写回。四条不变式：① 干净树跑一次逐字节不变；② 除 golden 自身外任何未提交改动 / 缺失或落后于 `src/` 的 `dist` ⇒ **拒跑并逐路径点名**；③ 改坏一个 `executeDigest` ⇒ 守卫只红那一处，跑脚本后 `git diff --numstat` 恰好 `1/1`；④ **不是门禁腿**（`gate.sh` 任何腿都不调用它——自动改基线比手工改更危险）。同时删除守卫内的 `PI_UPDATE_TOOL_SURFACE_GOLDEN` 写盘钩子：那是"在守卫里自动修好"的旁路，与 ③ 直接冲突
- `onedev_comment action=list` **客户端窗口化**（pi-onedev#83）：服务端 `GET /issues/{id}/comments` 不接受 offset/count（#88 实测），只能客户端做。新增 `order: "asc"|"desc"`（默认 `asc`，向后兼容）、`offset`（0-based，作用在排序之后）；响应从裸数组改为 `{order, offset, limit, totalCount, returned, truncated, nextOffset, comments, hint?}` —— 长命工单（地图/grilling 票）的尾部裁决不再结构性不可达。**不承诺带宽优化**（服务端仍回全量，省的是上下文）；`limit` 超客户端上限 200 或非法值 ⇒ VALIDATION 响亮报错（绝不静默钳制），窗口未覆盖全部评论时 `truncated: true` + `hint` 指路（消灭静默截断）
- onedev_ready 新参数（E）：`titlePrefix`（Title contains）、`query`（原始查询透传）、`closedStates`（多终态排除链，工具层从 config 注入）；阻塞者判定从 `state==="Open"` 改为「不在 closedStates 中」（大小写不敏感）
- onedev_ready 单 query 下推（pi-onedev#96）：未指派（`"Assignees" is empty`）、叶子性（`not (has any "Sub Issues")`）与图归属（`any "Parent Issue" matching (…)`）全部下推为一条 list query，**未启用阻塞过滤时恒 1 次 HTTP**（改造前 2N）；新增 `mapRef` 参数（既有 ref 文法）把前沿锚定到某张地图，`project` 降为可省（仅当 `mapRef` 带项目前缀）；两者都给且不一致 ⇒ fail-fast 不发请求
- issue 正文**锚点外科编辑** `descriptionEdits`（pi-onedev#42）：`onedev_issue({action:"update", descriptionEdits:[{oldText,newText}]})` 把 `edit` 工具的语义搬进 issue 正文。契约：每个 `oldText` 必须**恰好命中一次**（0 次 / ≥2 次 ⇒ `VALIDATION`，报出**命中次数** + **最近锚点候选** / 命中行号，且**零写入**）；所有 edits 对**同一份原始正文**匹配（非增量）⇒ 命中区间重叠即拒；原子：一次 `GET /issues/{id}` → 全或无 splice → 一次 `POST /issues/{id}/description`；与 `description`、`descriptionMode` **互斥**（且在任何 REST 调用之前校验，零请求）；形状（空数组/非数组/空 `oldText`/`oldText===newText`）同样前置拒绝。返回常规 brief + `descriptionDeltas`（逐条锚点/行号/长度变化）
- 正文写入 content-type **守卫**（pi-onedev#42）：`POST /issues/{id}/description` 用 `text/plain` 会返回 `200` 但**完全不生效**（静默陷阱）。守卫 `test/guards/description-edits.guard.test.ts` 的 mock **复刻了该陷阱**（非 `application/json` 的写入 200 但不落盘），判据钉在**请求头 + 服务端存储正文的逐字相等**上 ⇒ 写入通道一旦退化回 `text/plain` 当场爆红
- 工单模板 `onedev_issue action="template"`（pi-onedev#81）：**纯插件侧**内置骨架 + 变量填充，**零 HTTP / 零凭据**。`map`（wayfinder 五段式 Destination / Notes / Decisions so far / Not yet specified / Out of scope）、`research`（Question / Findings）、`task`（Question / Work / Done when）；不带 `templateKind` ⇒ 返回模板目录（自省）；未知 kind / 未知变量名 / 必填缺失 ⇒ `VALIDATION` 并列出合法清单，可选变量缺失渲染为可见 `<!-- TODO(name) -->`。`create` 不传 `description` 而传 `templateKind` ⇒ 正文**自动回填**（与 `description` 互斥，`templateVars` 无 `templateKind` 也报错；两者都在**建单之前**判，零工单零请求）。之所以不做服务端自省：`IssueTemplate` 模型虽在，但本实例 `~api` 面**没有读模板的端点**
- 建档流程抽为 `src/tools/issue-create.ts`（pi-onedev#81）：把「密级形状 → 模板回填 → resolveProject → createIssue → parent/sub 关联」写成**线性前置校验链**，使“每条校验真的在建单之前跑”成为可读可测的事实
- **状态流转面（pi-onedev#156）**：`onedev_issue({action:"update", targetState, comment?, ...})`。此前插件只能把票切到两个目标（`close`→`closedStates[0]`、`reopen`→`reopenState`），而实例侧 `POST /issues/{id}/state-transitions` 本就允许手工切到**任意**状态（`ManualSpec.toStates` 为空数组 = 任意目标；live 实测 `In Progress` / `In Review` / `Open` 三连 200）——这是**插件工具面的缺口**，不是平台限制。
  - 新纯函数模块 `src/issues/state-target.ts`（零 HTTP）：① 别名解析（config `states`，键与输入大小写不敏感，未命中原样透传）；② **closed 守卫**（`targetState` 指向 `closedStates` 内任何状态 ⇒ `VALIDATION` 并指路 `close`——`closeIssue` 是唯一挂 **Map Guard** 的路径，第二个关单入口等于给「防误关父地图」留绕过口）；③ 406 候选集 = 别名表取值 + `closedStates` + `reopenState`（**不再掺 stock 四态**：本实例真名是 `In Progress`/`In Review`，stock 名单与它完全对不上）；④ `claim` 的 start 目标（`states.inProgress`，缺失即 `VALIDATION`，不硬编码状态名）
  - `update` 的 `comment` 只随流转投递：无 `targetState` ⇒ 零 HTTP `VALIDATION`（update 没有独立评论通道，静默吞掉等于让调用方以为评论写了）；目标态已是当前态 ⇒ 零 POST + `noop:true` + comment 不写（幂等）；状态流转排在字段/正文写入**之后**（那些写入会触发实例自动流转，放前面等于自己先把方向盘让出去）
  - `transitionIssue` 只加「流转后**回读**」：`readbackState` + `stateVerified`，回读态 ≠ 目标 ⇒ `stateWarning`（真实病史：推分支→`In Progress`、开 PR→`In Review` 会在我们写完之后抢方向盘；回读不可用只标 `stateVerified:false`，**不**谎报“被改写”）
  - `onedev_act({action:"claim", start:true})`：认领成功后切 `states.inProgress`，**失败分离**——认领成功 + 流转失败 ⇒ `claimed:true` + `stateWarning`（票已经归你了，假装没认领就是撒谎）
  - 守卫：`test/guards/state-target.guard.test.ts`（纯函数面）+ `test/guards/state-transition-target.guard.test.ts`（T1–T10，判据打在 wire 请求体 / 请求日志 / 输出 JSON 上，逐轴配能编译的变异反证：删幂等 ⇒ POST 次数 0→1；别名直传 ⇒ body.state 变 `inProgress`；删 closed 守卫 ⇒ 零请求不再成立；候选掺 stock ⇒ 精确相等变红）
  - **父票派生告警 `derivationWarning`（#156 追加 · 工单评论 6102，配合 #158）**：实例的父子流转规则改成「父票状态完全由子票派生」（子票有 Open ⇒ 父票 Open；有 In Progress/In Review ⇒ 父票 In Progress；全 Closed ⇒ 父票 In Review）⇒ 对**有子票的票**手工设 `targetState` 几乎注定被覆盖。故仅当本次带 `targetState` 时额外查一次 `GET /issues/{id}/links`（判定**复用** `map-guard.ts` 的 `SPEC_SUB_ISSUES` + `fetchIssueLinks`，不另写等价逻辑；本票是 spec 1 边的 **source 侧**才是父票，方向性不能省——子票改状态正是正当路径），命中就挂 `derivationWarning`。三条纪律：① 无子票 ⇒ 该键**不存在**（键存在性断言，不是空字符串——“一律返回告警”蒙不过去）；② links 查询失败 ⇒ 不告警也**不失败**（提示不是守卫，流转照常返回）；③ 请求预算：带 `targetState` +1 次 GET，不带则请求数不变（守卫断言 links 请求次数 1 vs 0）
  - **反方向连带告警 `parentWarning`（#156 追加 · 实战踩坑）**：真正被踩到的是反方向——有人在**子票**上做正常的状态推进，父票（常是一张活地图）被连带推着走、还在父票上留下一串自动流转评论，当事人**根本不会意识到自己动了父票**。故**同一次** `GET /issues/{id}/links` 里同时判两个方向：本票是 spec 1 边的 **target 侧** ⇒ 它是子票，`sourceId` 就是父票 ⇒ 挂 `parentWarning`，文案**点名父票的 web 引用**（`path#number` / `#number`；多父票逐个点名）。**为此多花一次 GET**（`#156` 评论 6117 的裁定）：links 边只给 `internal id`，而 `internal id 1767` 对人不可读、对 agent 等于「请再发一次请求去翻译」——把成本转嫁给调用方比自己付一次更差。**降级**（提示不是守卫）：父票 GET 失败 / 编号不可用（权限、已删除、`null`）⇒ 退回 `internal id` 形态 + 文案显式声明「父票引用解析失败」，**流转照常成功**，绝不产出 `#undefined` / `#null` / `#NaN`（可用性闸门只认正整数）。纪律与 `derivationWarning` 同构：无父票 ⇒ 该键**不存在**（键存在性断言）；links 失败 ⇒ 两个键都不存在且流转照常成功。方向的唯一判据源收在 `src/issues/relation-warnings.ts`（`relationWarningsFromLinks`，零 HTTP），`update.ts` 只接线一次 `fetchRelationWarnings`。**请求预算**：不带 `targetState` ⇒ 0；带且无父票 ⇒ 1（仅 links）；带且有父票 ⇒ 2（links + 父票 GET）
  - 守卫（本轮增补）：`test/guards/relation-warnings.guard.test.ts`（纯函数面：方向性 / 自指不算 / Related 不算 / 多父票逐个点名 / 引用形态 `path#number` / 编号不可用不得产垃圾引用）+ `state-transition-target.guard.test.ts` 的 **T11**（有父票 ⇒ 键存在且点名 `demo/proj#7` 而非本票 `#8`；独立票与只有子票的票 ⇒ 该键不存在且**不发**父票 GET；links 失败 / 父票 GET 失败 / 编号 `null` ⇒ 不失败且退回 internal id；**三种预算各一条断言**：0 / 1 / 2）。变异反证：删父票方向检查 ⇒ T11 两条存在性断言红；父票 id 取 target 侧 ⇒ 点名断言红；一律返告警 ⇒ 三条负控红；删父票 GET ⇒ 5 处红（点名 + 预算）；编号闸门只挡 `undefined` ⇒ `#0` / `demo/proj#null` 两轴红
- 工单自定义字段 `fields` 读写（pi-onedev#61）：`onedev_issue` 的 `create` / `update` 接受 `fields`（键 = 字段 display name，多值用数组，如 `{"Tags":["wayfinder:map"]}`）。create 透传 `POST /issues` 的 `fields` 键（服务端**先校验再建单**，非法值不留半张票）；update 走 **`POST /issues/{id}/fields`**（整替替换，不复用 title/description 通道），`updated` 出现 `"fields"` 并带回回读值。两条路径都**写后回读**逐字段校验（集合相等，故服务端把标量收成数组不算失败）：update 回读不一致 ⇒ `VALIDATION` 响亮失败，create 因票已建出只给 `fieldsWarning`。形状前置（空对象 / `null` / 数组含非标量 ⇒ 零 HTTP 报错，`null` 在服务端是静默无操作）。服务端三种实测拒绝形态（`Invalid choice values: [x]` 400 无字段名 / `Invalid fields: X (value must not be empty…)` 400 / `Undefined field: X` **406**）统一包成 `code:"VALIDATION"` 信封，**点名字段 + 列可选值**（可选值与 `onedev_act({action:"schema", schemaAction:"fields"})` 同源自省；406 会按状态码被误映射成 `STATE_TRANSITION`，故显式盖码）

### Removed

- `onedev_ready` 的 per-candidate `GET /issues/{id}/fields` 与 `GET /issues/{id}/links` 两趟跟单（#96）——判据已下推；`/links` 曾保留给阻塞过滤，现已随后续 `#72`（`#97` 补齐 opposite 名）一并删除

### Fixed

- 容器探测窗口的溢出哨兵被钳位吃掉（pi-onedev#221 回修 W1）：修前 `fetchNestedContainers` 用 `min(MAX_FRONTIER_CONTAINERS + 1, ONEDEV_MAX_PAGE_SIZE)` 当窗口，表达式里的 `+1` 本意是「多要一行判溢出」，但两者都是 100 ⇒ 钳成 100，「窗口返回满一页」被读成「容器恰好一页」，窗口外那批容器连同其下就绪叶子**静默消失**（静默截断的第二种形态）。现在窗口是常量 `CONTAINER_PROBE_LIMIT`，判据改为 `issues.length >= probeLimit` ⇒ 命中的锚点记进 `unnamedContainers`（`{project,number,urlHint,named}`）并置 `pageTruncated`/`budgetExhausted`，`note` 点名「哪个锚点下还有未点名容器」。守卫 `test/guards/frontier-recursion.guard.test.ts` 的 4 条用例（窗口 = 单页这一事实 / 120 容器 ⇒ 点名锚点 / 窗口−1 ⇒ 零截断的反证 / 恰好一页 ⇒ 仍须点名），三处变异各自精准红（`>=`→`>`、删 `windowFull` 处理、删 note 出口）。
- 锚点单源收敛（pi-onedev#226）：`src/issues/topology.ts` 的 `childQuery`（`get_sub_issues` 读路径）改为消费 `parentAnchorClause`（`src/issues/ready-query.ts`），删掉 `any "Parent Issue" matching (…)` 的第二份生产者（`anchor()` 只继续服务反向 `any "Sub Issues" matching` 那条 query）；`#221` 的 depth / nestedContainers 语义零改动。守卫 `test/guards/anchor-clause-single-source.guard.test.ts`：全仓源码（src + scripts + test 的 `.ts`/`.mjs`）AST 字面量 census，生产域只允许唯一事实源函数体内的那一个站点，违规点名 `anchor-clause-not-single-source:<rel>:<line>`；反证覆盖 topology 手抄旧锚点 / 其它生产文件 / 事实源文件函数体外 / 测试域期望值不算生产者，并断言读路径 `directChildren` 的 query 与 `parentAnchorClause(...)` 逐字节相等。
- `onedev_ready` 排除 map 自身及父工单（pi-onedev#32）：在 frontier 扫描过滤中，排除 wayfinder:map 根工单（标题含 `wayfinder:map`）以及拥有 spec 1 Sub Issues 子边的主工单，确保 frontier 纯粹返回可认领施工的叶子工单；同步核验 blocking 入边方向性文档。
- 评论窗口在 `offset > 0` 时 `truncated` 与 `nextOffset` 自相矛盾（读到最后一段仍报 `truncated:true` 而 `nextOffset:null`）：判据从 `returned < totalCount` 收紧为 `start + returned < totalCount`，于是 `truncated ⇔ nextOffset !== null` 恒成立（pi-onedev#112 顺带修正）

- `/onedev-doctor --json` 的机器出口（pi-onedev#182）：此前 `--json` 只有 `ctx.ui.notify` 一个出口——TUI 里约 30 行后被截断/覆盖，`pi -p` 下 stdout **一个字节都没有**（命令确实执行了）。现在 `--json` 必然产出**完整可复制**的字节流：非交互（`print` / 非 TTY）写 stdout（直接 `writeSync(1,…)`，绕过宿主对 `process.stdout.write` 的转投），交互 TUI 写 `$XDG_STATE_HOME/pi-onedev/doctor-<ts>.json`（未设置时回退 `/mnt/tmp/pi-onedev-doctor-<ts>.json`，0600）并通告路径；**无 UI**（`hasUI=false`，即 print/json 模式）时路径与写失败改走 **stderr**（那些模式下 `notify` 是宿主注入的空操作，旧实现等于没宣告）；fd 写入循环写满并对 EAGAIN 退避重试，短写不再静默截断 JSON。文本与 JSON 仍同源（一份 `DoctorReport` + 两个渲染器），`--help`/未知参数语义不变
  - 守卫：`test/guards/doctor-json-exit.guard.test.ts`（无 UI ⇒ stderr 点名路径 / 写失败响亮）+ `test/doctor-json-exit.test.ts`（短写续写、EAGAIN 退避、对端关闭必须抛错）

### Changed

- **BREAKING** 旧复合标签字段退役，`Type` 成为地图/角色语义唯一承载（pi-onedev#155）：删掉 `isWayfinderMap` 的标签兜底分支与 `ready` 的 `not ("Tags" is "wayfinder:map")` 子句（地图排除只剩 `not ("Type" is "map")`）；`KNOWN_ISSUE_FIELDS` 同步移除该字段；`docs/agents/instance-bootstrap.md` 只剩 `Blocks`/`Blocked By` 侧（只读校验器从 14 轴降到 3 轴 `B1/B1a/C1`）；`smoke:live` 的 `pickMap` 改按 `"Type" is "map"` 找地图（此前找 `[wayfinder:map]` 标题，在真地图项目上直接 `REFUSED[NO_MAP]`）；新增 `test/guards/tags-retirement.guard.test.ts` 全域哨兵（`src/` 零 `Tags` 字面量（AST + 文本双判）、`KNOWN_ISSUE_FIELDS` 精确相等、`docs/`+`skills/` 不得再用标签表达 wayfinder 身份）
- **BREAKING** 列表完整性投影（pi-onedev#112）：`onedev_issue list` 的 `total` 删除，改出 `{returned, truncated, nextOffset}`；`onedev_act` 的 `pulls` / `builds` / 项目级 `iterations` 从**裸数组**改为 `{returned, truncated, nextOffset, <items>}`；`issue get_sub_issues` 的节点计数键 `total` → `returned`（语义不变，名字不再冒充总数；该面是节点预算型截断，故不给 `nextOffset`）。批处理聚合里的 `total`（`{total, succeeded, failed, results}`）**保持不动**——那是真的「输入条数」
- **反向约束（不可「修」）**：`src/client.ts` 的 `getPaged` 终止判据 `batch.length < count ⇒ break` 是**正确的**（短页 ⇔ 最后一页不满 ⇔ 服务端没有更多），`#97` 的勘误已撤回「满页被钳制」的错误结论；本次只把它连同 `exhausted` 事实一起抽成 `getPagedResult`（`getPaged` 退化为薄壳），**没有**改成「多问一次」的存在性探针（实测 1673 行/limit=250 仍是 3 次请求：100/100/50）
- **BREAKING** `onedev_ready` 阻塞轴下推（pi-onedev#72）：`blockingSpecIds`（数字 spec id 数组）→ `blockingLinkNames`（link **名字**数组，默认 `["Blocked By"]` = `#97` 给 `Blocks` 补的 opposite/入边名）。三条连带契约：① 过滤**恒开且由服务端谓词执行**（`not (any "Blocked By" matching ("State" is not "<closed>"))`），于是 #82 那套「必填 fail-closed + 显式 `[]` 关闭」在物理上失去意义——`blockingSpecIds` 连同其 `required` 断言整体删除，`[]` 现在是 VALIDATION（不允许退回未过滤），返回体 `blockingFilterApplied` 与 `blockedBy` 也一并删除（恒真/恒空字段无信息量）；② per-candidate `GET /issues/{id}/links` + `GET /issues/{id}` 扫描删除 ⇒ ready 全程**恒 1 次 HTTP**（不再有 `1+K+M` 那一档）；③ 实例没配该 link spec 时报**结构化错误**点名叫缺哪个 + 指路 `~administration/settings/issue-links`（406 与 live 实测的 `HTTP 500 Link spec not found` 两种形态都覆盖），**绝不静默退回未过滤集合**
- **BREAKING** `onedev_issues action=close` 参数 `ref:string` 改 `refs:string[]`（D.2/F）；reopen 保持单数签名，薄壳化到配置的 reopenState（D.3）
- onedev_ready 主查询从 `"State" is "Open"` 改为每终态 `"State" is not "<X>"` 的 and 链 + 可选 titlePrefix/query 子句（复用 qv() 转义）（E）
- SKILL.md / docs/agents/issue-tracker.md 同步 close refs[] 示例、transition 用法与 ready 新参数说明（G）

## [Unreleased]

### Added

- `onedev_iterations` 工具（R3 #8，第 11 个工具；v2 候选 infra#12 提前落地）：迭代只读 `list`（project-scoped，可选 name/closed/startBefore/startAfter/dueBefore/dueAfter 过滤）/`get(iterationId)`，REST `GET /projects/{projectId}/iterations` 与 `GET /iterations/{id}`；startDay/dueDay 为 epoch days（非毫秒）。SPEC/SKILL/README 工具清单同步补齐，冒烟测试加全量工具面守卫（精确集合匹配，防漂移）
- 批处理逐项成败测试（R3 #9）：issues create/update batch、comments add batch、links add batch 各含「部分失败」路径，断言 `{total, succeeded, failed, results}` 聚合准确且 `results[].error` 不嵌套（OneDevError.translated 已翻译错误透传、原始 Error 只翻译一次）
- close/reopen 自定义状态名失败提示（R3 补验 B）：目标态固定为 stock 名 Closed/Open（GlobalIssueSetting.java 默认 StateSpecs）；实例自定义状态名时服务端回 406 No applicable manual transition spec（IssueResource.transitState → Project.getManualSpec），错误文案附「实例可能自定义状态名」提示。不做动态解析：OneDev REST 无非 admin 的状态名查询端点（唯一候选 GET /settings/issue 需管理员权限），SPEC/docs 同步标注限制
- 写入防呆（text-hygiene）：`onedev_issues` / `onedev_comments` 所有 create/update/comment 路径在发 REST 前自动修复字面转义（`\n`/`\r\n`/`\r`/`\t` → 真实字符，代码段内保持原样，双写 `\\n` 不动）；U+FFFD 与双重编码乱码仅中文告警不阻断，notices 经结果的 `hygiene` 字段返回
- 统一单操作 brief 契约（#5）：issues create/get/update/close/reopen 与 comments add 单操作返回 `{ref, number, id, state?, title?, urlHint, webUrl, oneLiner}`；`webUrl` 为账号 server base 推导的可点击绝对地址；`oneLiner` 为渲染好的单行 markdown（如 `[pi-graphmem#31 ✅ Open->Closed] 标题`），状态符号（🔵/✅/🟣/❌/⚪）全插件唯一源 `src/format.ts statusSymbol()`；create 原 `{id, hygiene}`、close 原 `{number, fromState, toState}` 等旧字段全部保留（只增不删）；batch `results[]` 成功元素同构；create 后零二次查询即可链式 update/close/comment
- close/reopen 幂等语义（#6）：目标态与当前态一致（大小写不敏感）时跳过 state-transitions POST、comment 不投递，返回 `noop: true` 的成功简报（OpBrief 同形状，含 `ref/state/title/urlHint`）；任何批处理聚合计入 succeeded 而非 failed；仅真异常（权限不足/工单不存在等）报错，文案沿用 #4 三级分类。实测依据：OneDev 服务端对同态重复迁移回 HTTP 200+空 body，幂等判定须在客户端做

### Fixed

- `onedev_ready`：阻塞判断改为方向性——仅入边（target 为当前工单且 source 仍 Open）算被阻塞；作为 Blocks 边的 source 不再误判为 not-ready（#2）
- `qv()` 查询值转义补齐（#17）：反斜杠先于双引号转义（OneDev IssueQuery.g4 Quoted 规则中 `\` 是转义符），含 `\` 的值不再吞掉后续字符或致 MalformedQuery；测试按 g4 规则回放断言
- 链接 spec 文案纠偏（#16）：1:N 错误文案不再指向不存在的 stock "Blocks(3)"，改为「依赖/关联请用 Related(2)；specId>2 为实例自定义 spec，以 docs/agents/issue-tracker.md 为准」（stock 仅内置 1=Sub Issues、2=Related，见 DefaultDataService.java）；`onedev_links` 工具 description/specId 参数说明同步修正；specId>2 的 add 失败信息自动附自定义 spec 提示
- `onedev_comments` / `onedev_links` / `onedev_assignees` 注册面补可选 `project` 参数并透传 ops 层（#11）：裸引用（`"#12"`/`"12"`）配合 project 即可定位，不再永远失败且报错指路到不存在的参数
- claim TOCTOU 加固（R2 #12）：set 前立即复查 assignees 快照，发现并发认领即拒绝写入并返回 contention（持有人 + 时间），不再可能静默覆盖；OneDev REST 无条件更新端点（IssueResource.setFields 无 If-Match/版本前置），残余竞态如实记录于 SPEC
- 批处理双重翻译消除（R2 #14）：单操作已 wrap 出翻译后的 OneDevError 时，批处理 catch 原样使用（OneDevError 新增内部 `translated` 标记 + `batchItemError()`），仅对原始 Error 走 translateError，指导语不再嵌套重复（issues/comments/links 三处批路径）
- 默认 get 附带 custom fields（R2 #13）：非 verbose 的 get 响应补上 `fields` 字段（数据本就取回），工具描述「Custom fields ride along on get」与实现一致；verbose 行为不变
- 构建日志端点纠正（R3 补验 A）：logs 从不存在的 `GET /builds/{id}/log?offset&count` 改为 OneDev 16.5.x 实际的 `GET /streaming/build-logs/{buildId}` 二进制帧流（BuildLogStreamResource.java；BuildResource 无 /{buildId}/log 路由），插件解帧为 `[status: X]` + 逐行文本；工具面移除无意义的 offset/count 参数。服务端对已结束构建一次性回日志且仅保留最后 ~1000 条（MAX_LOG_ENTRIES=1000 反向读取），超长日志头部截断为已知限制；注册描述与 SPEC/SKILL/docs 同步纠偏
- 凭据文档与实现同步（R3 #10）：README「vaultKey 为 v2 预留、遇到即忽略」与 config.ts 注释「v2 未实现报错」均为过时表述，纠正为实际行为——`vaultKey` 与 `token` 平级二选一，无 token 时经 `pi-vault-rust get <key>` 现取密钥（不落盘）；SKILL/README/docs 写明完整凭据优先级链（显式 account > env PI_ONEDEV_TOKEN > defaultAccount，账号内 token 优于 vaultKey），基准为 src/config.ts + src/vault.ts + src/index.ts makeClient()

### Changed

- `onedev_issues action=list` 分页傻瓜化（#18）：`limit` 超过服务端上限 100（RestConstants.MAX_PAGE_SIZE，非 admin 账号超限直接被拒）时客户端钳制并在响应 `hint` 说明「limit 已钳制到服务端上限 100」；返回形状从裸数组改为 `{total, issues, hint?}`；带 `offset` 时为单页窗口语义（一次 GET 无续页循环），已在 docs 写清
- 全局 list urlHint 补全（R2 #15）：不带 project 的全局 list 用一次 projects.list 按 projectId 把 `"#N"` 补全为完整 `"path#N"`（消除 #4 事故的歧义形状）；映射失败降级并在 `hint` 说明

## [0.1.0] - 2026

### Added

- 由 pi-ts-toolkit 模板生成的初始骨架：register(api) 入口 + greet 示例工具（可删）
- 门禁阶梯 build/check/test/check:deep/gate；toolkit-guard 三断言加载守卫
- skills/docs 分层文档骨架；CI 与 release workflow
