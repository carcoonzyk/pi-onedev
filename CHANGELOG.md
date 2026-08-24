# Changelog

本仓库遵循 [Keep a Changelog](https://keepachangelog.com/) 格式；
版本号通过手动编辑此处 + 打 tag 发布（单包仓库，不引入 changesets）。

## [Unreleased]

### Fixed

- `onedev_ready`：阻塞判断改为方向性——仅入边（target 为当前工单且 source 仍 Open）算被阻塞；作为 Blocks 边的 source 不再误判为 not-ready（#2）
- `qv()` 查询值转义补齐（#17）：反斜杠先于双引号转义（OneDev IssueQuery.g4 Quoted 规则中 `\` 是转义符），含 `\` 的值不再吞掉后续字符或致 MalformedQuery；测试按 g4 规则回放断言
- 链接 spec 文案纠偏（#16）：1:N 错误文案不再指向不存在的 stock "Blocks(3)"，改为「依赖/关联请用 Related(2)；specId>2 为实例自定义 spec，以 docs/agents/issue-tracker.md 为准」（stock 仅内置 1=Sub Issues、2=Related，见 DefaultDataService.java）；`onedev_links` 工具 description/specId 参数说明同步修正；specId>2 的 add 失败信息自动附自定义 spec 提示
- `onedev_comments` / `onedev_links` / `onedev_assignees` 注册面补可选 `project` 参数并透传 ops 层（#11）：裸引用（`"#12"`/`"12"`）配合 project 即可定位，不再永远失败且报错指路到不存在的参数
- claim TOCTOU 加固（R2 #12）：set 前立即复查 assignees 快照，发现并发认领即拒绝写入并返回 contention（持有人 + 时间），不再可能静默覆盖；OneDev REST 无条件更新端点（IssueResource.setFields 无 If-Match/版本前置），残余竞态如实记录于 SPEC
- 批处理双重翻译消除（R2 #14）：单操作已 wrap 出翻译后的 OneDevError 时，批处理 catch 原样使用（OneDevError 新增内部 `translated` 标记 + `batchItemError()`），仅对原始 Error 走 translateError，指导语不再嵌套重复（issues/comments/links 三处批路径）
- 默认 get 附带 custom fields（R2 #13）：非 verbose 的 get 响应补上 `fields` 字段（数据本就取回），工具描述「Custom fields ride along on get」与实现一致；verbose 行为不变

### Changed

- `onedev_issues action=list` 分页傻瓜化（#18）：`limit` 超过服务端上限 100（RestConstants.MAX_PAGE_SIZE，非 admin 账号超限直接被拒）时客户端钳制并在响应 `hint` 说明「limit 已钳制到服务端上限 100」；返回形状从裸数组改为 `{total, issues, hint?}`；带 `offset` 时为单页窗口语义（一次 GET 无续页循环），已在 docs 写清
- 全局 list urlHint 补全（R2 #15）：不带 project 的全局 list 用一次 projects.list 按 projectId 把 `"#N"` 补全为完整 `"path#N"`（消除 #4 事故的歧义形状）；映射失败降级并在 `hint` 说明

### Added

- 写入防呆（text-hygiene）：`onedev_issues` / `onedev_comments` 所有 create/update/comment 路径在发 REST 前自动修复字面转义（`\n`/`\r\n`/`\r`/`\t` → 真实字符，代码段内保持原样，双写 `\\n` 不动）；U+FFFD 与双重编码乱码仅中文告警不阻断，notices 经结果的 `hygiene` 字段返回
- 统一单操作 brief 契约（#5）：issues create/get/update/close/reopen 与 comments add 单操作返回 `{ref, number, id, state?, title?, urlHint, webUrl, oneLiner}`；`webUrl` 为账号 server base 推导的可点击绝对地址；`oneLiner` 为渲染好的单行 markdown（如 `[pi-graphmem#31 ✅ Open->Closed] 标题`），状态符号（🔵/✅/🟣/❌/⚪）全插件唯一源 `src/format.ts statusSymbol()`；create 原 `{id, hygiene}`、close 原 `{number, fromState, toState}` 等旧字段全部保留（只增不删）；batch `results[]` 成功元素同构；create 后零二次查询即可链式 update/close/comment
- close/reopen 幂等语义（#6）：目标态与当前态一致（大小写不敏感）时跳过 state-transitions POST、comment 不投递，返回 `noop: true` 的成功简报（OpBrief 同形状，含 `ref/state/title/urlHint`）；任何批处理聚合计入 succeeded 而非 failed；仅真异常（权限不足/工单不存在等）报错，文案沿用 #4 三级分类。实测依据：OneDev 服务端对同态重复迁移回 HTTP 200+空 body，幂等判定须在客户端做

## [0.1.0] - 2026

### Added

- 由 pi-ts-toolkit 模板生成的初始骨架：register(api) 入口 + greet 示例工具（可删）
- 门禁阶梯 build/check/test/check:deep/gate；toolkit-guard 三断言加载守卫
- skills/docs 分层文档骨架；CI 与 release workflow
