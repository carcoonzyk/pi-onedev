# pi-onedev 实现规格（设计契约 v1）

pi 编码代理的 OneDev 集成扩展（TypeScript）。工具面对标 `pi-gitea-rust` 全家桶，按 OneDev REST API 现实改造，并在 `pi-onedev#54` 收敛为 **4 个**（唯一真相源：`src/tool-surface.ts` 的 `EXPECTED_ONEDEV_TOOLS`）。

## 参考资料

- **参考实现（只读）**: `pi-gitea-rust`
  读其 `src/*.rs` 学习工具语义/参数命名/返回结构约定，移植为 TS 语义
- **活实例 Swagger**: `https://<your-onedev-server>/~api/`（管理员凭据从本地环境提供，不入库）
- **行为参考**: github.com/theonedev/tod 源码；docs.onedev.io
- 已核实端点: `/issues` `/issue-comments` `/issue-links` `/projects` `/repositories` `/pulls` `/builds`（认证: HTTP Basic + PAT，Basic 用户名可为任意、密码为 token）

## 认证（v1）

配置文件 `~/.pi/agent/pi-onedev.json`（权限必须 0600，加载时校验并警告）:

```json
{
  "defaultAccount": "carcoonzyk",
  "accounts": {
    "carcoonzyk": { "server": "https://www.onedev.test", "token": "<PAT>" }
  }
}
```

- env 覆盖: `PI_ONEDEV_TOKEN`(+`PI_ONEDEV_SERVER`) → 合成临时账户 `"env"`
- `accounts[*].vaultKey`: 已接线 pi-vault-rust——账号无 token 时经 `pi-vault-rust get <key>` 现取密钥（不落盘、不经配置文件持久化），与 token 平级
- **多账户约定**: 每个工具带可选 `account` 参数；缺省 `defaultAccount`；未知账户名 → 报错并列出可用账户
- token 经 HTTP Basic（密码位）发送

## 工具清单（10 叶 / 26 能力槽）

| 工具 | 操作 | 备注 |
| --- | --- | --- |
| onedev_issue | get（`method`：get / get_comments / get_sub_issues / get_parent / get_fields；`depth` 支持 1..N 或 `"all"` 真递归）/ create（`parentRef` 直挂父单、`subIssues` 批量派生）/ update（`descriptionMode` replace·append ＋ `descriptionEdits` 锚点外科编辑 ＋ `targetState` 状态流转）/ close（批量 refs:[], closeMap 可选）/ reopen / list（state·query·offset）/ template / claim / link / search | 读法用 `method` 统一（`tree:true` 仅为等价别名）；`include`/`exclude` 裁剪字段族，`verbose` 降为 `include:["all"]` 语法糖；custom fields 即标签体系；close 内置 Map Guard；`targetState` 收真名或 config `states` 别名（终态目标零 HTTP 被拒 ⇒ 关单入口唯一），流转后回读、被自动流转改写 ⇒ `stateWarning` |
| onedev_comment | add / list（`limit`·`offset`·`order`） | 客户端窗口化：limit 超上限直接报错，绝不静默钳制 |
| onedev_frontier | **frontier 组合查询**（无 action 开关，1 槽） | open + 无未关 blocking 依赖（方向性入边 incoming-only，source 侧不阻断）+ 未指派 + 叶子 + （`mapRef` 给定时）属该地图；阻塞轴**恒开**（link 名 `Blocked By` 默认，`blockingLinkNames` 可覆盖，无关闭口子；实例缺该 spec ⇒ 结构化错误点名，绝不退回未过滤）；**全部判据下推为服务端 query**（地图锚定路径 = 前沿 1 次 + 嵌套容器探测 1 次；递归时每容器 +2，只随容器数增长）；`depth`（默认 1 / `"all"`）决定下潜层数，非递归时容器票以 `nestedContainers` 显式点名（**禁静默空集**）；wayfinder 核心操作。旧名 ready 已按 `pi-onedev#214` 硬切 |
| onedev_pull | 列表 / 详情（无 action 开关，1 槽） | PR 只读面：`pullId` 取单条或 `query`/`limit` 列列表；列表信封 = `{returned, truncated, nextOffset, pulls}` |
| onedev_build | 列表 / 状态 / 日志 / 触发 / 质量报告（无 action 开关，1 槽） | 构建面：`buildId` + `buildLogs:true` 走 `/streaming/build-logs/{id}` 二进制帧流；`trigger:{…}` 走 `POST /job-runs` 两形态（`pullRequestId` ⇒ JobRunOnPullRequest；否则 JobRunOnCommit，`project` 路径换 projectId、`ref` 规范化、`commit` 缺省反查 head、`reason` 默认 `agent trigger`，返回 `{buildId}`）；`buildId` + `problems:{reportName,severityLevel?}` / `tests:{reportName,artifactPath?}` 走 `/tod` 两端点（由 build 推导 currentProject+reference；`severityLevel` 默认 LOW；混形（含 problems/tests 与列表键 query/limit 同传）/非法值零 HTTP VALIDATION；`/tod` 失败透传 + 路由缺失 hint）；trigger 与既有形状同传零 HTTP VALIDATION |
| onedev_plan | iterations / projects / worklog / audit（4 槽） | 规划与流水：迭代（list/get/schedule/unschedule）+ 项目（list/get/create）+ 工时（list/log/estimate）+ 审计时间线（`GET /issues/{id}/changes` 归一）。能力闸门 403≠404≠406 |
| onedev_meta | context / schema（2 槽） | 会话与环境（whoami / health / config）+ 契约自省（字段池 / 链接名 / 查询 DSL / 提交规范 / 管理员视图）。独立成叶的举证见 `pi-onedev#210`：失败面是鉴权/配置/版本，不是资源 404/分页 |
| onedev_attach | attachment（无 action 开关，1 槽） | 取值子形状：`{ref}` 清单 / `{ref, attachmentPath}` 上传（`octet-stream`，≤64MB）/ `{attachmentUrl, outputPath}` 下载落盘（64MiB 限流 + sha256 + 同源白名单）；upload/download 键混用零请求 VALIDATION |
| onedev_settings | settings（无 action 开关，1 槽） | 分支保护读-改-写：`GET/POST /projects/{projectId}/setting` 整包覆盖，只 splice 目标 pattern 的 `jobNames` / `requireStrictBuilds`；三层闸门（`dryRun:true` 默认 → `confirm`=`project:branch` → `PI_ONEDEV_ALLOW_SETTINGS_WRITE=1`）；apply 比对 `snapshot` 防并发，写后回读不一致 ⇒ `CONFLICT`；403→AUTH、400→VALIDATION |
| onedev_migrate | migrate（无 action 开关，1 槽） | 工单/评论迁移：`dryRun:true`（默认）只读计划（零写）；`dryRun:false` + `confirm` 与 `targetProject`/`targetRef` 精确匹配后 apply（marker 幂等、引用重写绝不留裸 `#N`）；comment scope `deleteSource` / `tombstone`（默认 false；`tombstone:true` 需 `deleteSource:true`） |

### 次级动作的已实测细节（五面拆出后仍逐条保留）

- `onedev_issue({action:"link", ...})`: 关系边含 parent-child `specId` 1（source=父侧, target=子侧）与 blocking `specId` 3（方向性入边阻断 incoming-only, source=blocker, target=blocked，已实测确认）；`claim` 可带 `start:true` 认领后切到 config `states.inProgress`（失败分离：`claimed:true` + `stateWarning`）；`search` 与 `list` 同一条读路径（同一信封），只是 `query` 必填
- `onedev_build({buildId, buildLogs:true})`: OneDev 特有；日志走 `/streaming/build-logs/{id}` 二进制帧流解帧为文本，不支持 offset/count，服务端只保留最后 ~1000 条（BuildLogStreamResource.MAX_LOG_ENTRIES）
- `onedev_build({trigger:{…}})`: 触发构建（#264/#253）：`trigger:{project, ref, job, commit?, reason?, params?}` ⇒ `@type:JobRunOnCommit`（`project` 经 `GET /projects/ids/{path}` 换 `projectId`；`ref` 规范化 `refs/heads/…`；`commit` 缺省按 branch/tag head 反查）；`trigger:{pullRequestId, job, reason?, params?}` ⇒ `@type:JobRunOnPullRequest`；`params` 仅收 `Record<string,string[]>`（非法值零 HTTP VALIDATION）；返回 `{buildId}`，不暴露 `/trigger-job`
- `onedev_build({buildId, problems:{reportName, severityLevel?}})`: OneDev 特有；先 `GET /builds/{id}` → `number`+`projectId` → `GET /projects/{projectId}` → `path`，再 `GET /tod/get-build-code-problems?currentProject=<path>&reference=<path>#<number>&reportName=...&severityLevel=...`；`severityLevel` 默认 `LOW`（全量），合法值 `CRITICAL`/`HIGH`/`MEDIUM`/`LOW`（`HIGH` 得到 `CRITICAL`+`HIGH`；服务端按 `severity.ordinal() <= 传入` 过滤），非法值零 HTTP `VALIDATION`；问题对象数组原样透传（`severity`/`message`/`file`/`beginLine`/`endLine` 或 `target`/`platform`）
- `onedev_build({buildId, tests:{reportName, artifactPath?}})`: 同一推导链后 `GET /tod/get-build-unit-test-report?...`；不传 `artifactPath` 时单测报告结构 `{hasTestCaseDuration, testSuites, testCases}` 原样透传；`artifactPath` 提供时服务端返回 StreamingOutput 附件（非 JSON 报告），本读面按 UTF-8 文本原样返回字符串、**仅支持文本附件**（二进制附件会被 UTF-8 解码替换字符破坏，需专用落盘下载面）；`/tod` 非稳定契约：失败原样透传服务端状态码+消息，路由纯文本裸 404/405 附 hint「`/tod` 端点不可用（OneDev 可能升级移除）」（HTML 404 不误判为路由缺失）；不包 `/tod/get-previous-successful-similar-build`
- `onedev_plan({action:"iterations"})`: 除 list/get 外支持 `schedule`（ref + iterationIds，实体体就是 `List<Long>`）/ `unschedule`；`startDay`/`dueDay` 为 epoch days
- `onedev_attach({ref, attachmentPath})`: `octet-stream` 原始字节上传（≤64MB，不做远程抓取）；`onedev_plan({action:"audit"})` 归一 `GET /issues/{id}/changes`；`worklog` 的 `minutes` 单位是**分钟**（不是小时）

## 关键语义

- **双空间引用解析（#4）**: 引用首选 "projectPath#number"（项目内编号空间）；编号查不到时按全局内部 id 反查一次（GET /issues/{id}，与 getIssueFields 同一 id 空间先例），命中同项目则换算真实 number/projectPath 继续执行，并在响应附 `resolvedBy: "id N -> path#M"`；命中他项目不自动改写目标（防误关），报「疑似误用全局内部 id」并附映射建议；裸 `#N`/`N` 且无 project 时尽力列出候选项目。三类文案（格式非法 / 编号在该项目不存在 / 疑似误用全局内部 id）集中在 src/errors.ts 构造
- **project 参数与裸引用（#11）**: `onedev_comment` 与 `onedev_issue`（claim / link / search）注册面均有可选 `project` 参数并透传给 ops 层 defaultProject；裸引用（`"#12"`/`"12"`）必须配合 `project` 才能定位
- **分页语义（#18 / #39 / #40）**: 单批 count 与总 limit 解耦。`onedev_issue` 的 list 暴露可选 `offset` 参数。不带 `offset` 时自动跨页连续翻页拉取目标 `limit` 条（单批 <= 100，跨页无缝拼接）；带 `offset` 为单页窗口语义（一次 GET，count 钳制到服务端上限 100 并附 hint 说明，跳过跨页循环）。评论窗口（#83）与审计窗口（#64）走各自的 `limit`/`offset`，不共用这条续页循环
- **全局 list urlHint 补全（R2 #15）**: 不带 project 的全局 list 按响应 projectId 收集去重，用一次 projects.list 建 projectId→path 映射，把每个 brief 的 urlHint 从歧义的 `"#N"` 补全为完整 `"path#N"`；映射构建失败时降级为 `"#N"` 并在 `hint` 明确说明
- **链接 spec 文案（#16）与方向性约定**: stock 仅内置 `1="Sub Issues"`（source=父侧，1:N）与 `2="Related"`（对称）（DefaultDataService.java）；不存在 stock "Blocks(3)"；specId>2 为实例自定义 spec（Blocks 为方向性入边阻断 incoming-only，blocker 恒置 source，blocked 恒置 target），失败信息指向 docs/agents/issue-tracker.md；查询值转义 `qv()` 同时处理反斜杠与双引号（IssueQuery.g4 Quoted 规则）
- **Map Guard 地图守护机制（#34 / #153 / #155）**: OneDev 服务端默认工作流规则会在所有 Sub Issues 关闭时自动联动关闭父级 Issue。当 Wayfinder 主地图下的最后一批子工单 close 时，父级地图会被误关，破坏地图生命周期由人类显式管理的纪律。`onedev_issue({action:"close"})` 内置 Map Guard：在 close 处理完目标工单后，检测被关闭工单是否存在通过 `specId: 1`（Sub Issues）关联的父级 Issue（target 是子工单，source 是父工单）；若父工单的 `Type` 含成员 `map`（多值 ChoiceField 的成员判定；**标题不参与**，旧复合标签字段已退役）且调用方请求的关闭列表并不包含该 Map 自身（且未显式传 `closeMap: true`）；若该父级 Map 此时处于 Closed 状态（被服务端工作流联动误关），`pi-onedev` 自动执行一次 reopen 维持其 Open 状态，并在结果提示 `hint` 中明确说明 `[Map Guard] 检测到父级地图 ${mapRef} 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态`；若需正常关闭主地图，可在 close 参数中显式传入 `closeMap: true` 或直接将 Map 自身加入 `refs`。
- **认领(claim)（R2 #12）**: 先 GET 校验未指派 → **写前快照复查**（再 GET 一次，若已被并发指派则拒绝写入并返回冲突信息，绝不覆盖他人）→ 设置 → 回读校验是自己；冲突时返回明确冲突信息（谁在何时占的）。OneDev REST 对 Assignees 字段无条件更新端点（IssueResource.setFields 无 If-Match/版本前置条件），快照与设置之间的残余竞态由回读校验兜底
- **close/reopen 状态名限制（R3 补验 B）**: 目标态固定为 stock 名 `Closed` / `Open`（GlobalIssueSetting.java 默认 StateSpecs）；实例可自定义状态名时操作收 HTTP 406（No applicable manual transition spec，IssueResource.transitState → Project.getManualSpec）；OneDev REST 无非 admin 的状态名查询端点（唯一候选 GET /settings/issue 需管理员），故不做动态解析，失败文案附「实例可能自定义状态名」提示
- 写操作尽量幂等友好；错误消息含 HTTP 状态码 + 响应体摘要
- 输出精简：默认只回关键字段（number/title/state/assignee/关键日期），verbose 才全量

### 统一单操作 brief 契约（#5）

所有单操作（`onedev_issue` 的 create/get/update/close/reopen、`onedev_comment` 的 add）返回统一 brief 形状 `{ref, number, id, state?, title?, urlHint, webUrl, oneLiner}`：

- `ref`/`urlHint` = 规范引用 `projectPath#number`；`webUrl` = 账号 server base + 项目 path 的可点击绝对地址（与 `projectUrls` 同一推导，server 不可知时为 null）
- `oneLiner` = 渲染好的单行 markdown：`[ref 符号] 标题` / 变更态 `[ref 符号 from->to] 标题`（如 `[pi-graphmem#31 ✅ Open->Closed] 标题`）；状态符号唯一定义在 `src/format.ts statusSymbol()`（🔵 Open / ✅ Closed / 🟣 Merged / ❌ Rejected / ⚪ 未知）
- 向后兼容只增不删：create 保留 `{id, hygiene?}`，close/reopen 保留 `{number, fromState, toState, resolvedBy?, noop?}`，comments add 保留 `{id(评论 id), issue(工单号), hygiene?}`；get 在原 IssueBrief 上追加新字段并将 `urlHint` 规范化为带项目路径的全限定形式
- batch/single 同构：batch `results[]` 成功元素携带相同 brief 字段（update/comments 批内 `ref` 保持调用方输入回显）
- 目标效果：create 之后调用方零二次查询即可继续 update/close/comment；create 的 brief 为尽力而为（POST 成功后的回读失败时降级回旧形状，不报错）
- close/reopen 幂等语义（#6）：目标态与当前态一致（大小写不敏感）时不发 POST、comment 不投递，返回 `noop: true` 的成功简报（OpBrief 同形状）；任何批处理聚合计入 succeeded 而非 failed；仅真异常（权限不足/工单不存在等）报错，文案沿用 #4 三级分类

## 验收标准

1. `verify_standards` 通过；`npm run build` + tsc strict 零错误
2. 活实例冒烟各一次真实调用成功: `onedev_meta({action:"context"})` / `onedev_plan({action:"projects"})` / `onedev_issue({action:"list"})` / `onedev_frontier`
3. 单测: config 加载、account 解析、claim 冲突路径（mock HTTP）
4. 工具面与文档一致：`test/guards/tool-surface-golden.guard.test.ts`（注册面 == 名单）与 `test/guards/docs-tool-names.guard.test.ts`（README / SPEC / issue-tracker 里的 `onedev_*` 名 ⊆ 名单）双 guard 必须同时绿

## 边界（红线）

- 只写 `PLUIN/pi-onedev/**`，不动其他任何目录
- 不 git push（工作树交付，父代理验收后统一处理）
- webhook 管理 / vault 集成 = v2，本期不做
