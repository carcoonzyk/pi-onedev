# Changelog

本仓库遵循 [Keep a Changelog](https://keepachangelog.com/) 格式；
版本号通过手动编辑此处 + 打 tag 发布（单包仓库，不引入 changesets）。

## [Unreleased]

### Fixed

- `onedev_ready`：阻塞判断改为方向性——仅入边（target 为当前工单且 source 仍 Open）算被阻塞；作为 Blocks 边的 source 不再误判为 not-ready（#2）

### Added

- 写入防呆（text-hygiene）：`onedev_issues` / `onedev_comments` 所有 create/update/comment 路径在发 REST 前自动修复字面转义（`\n`/`\r\n`/`\r`/`\t` → 真实字符，代码段内保持原样，双写 `\\n` 不动）；U+FFFD 与双重编码乱码仅中文告警不阻断，notices 经结果的 `hygiene` 字段返回
- 统一单操作 brief 契约（#5）：issues create/get/update/close/reopen 与 comments add 单操作返回 `{ref, number, id, state?, title?, urlHint, webUrl, oneLiner}`；`webUrl` 为账号 server base 推导的可点击绝对地址；`oneLiner` 为渲染好的单行 markdown（如 `[pi-graphmem#31 ✅ Open->Closed] 标题`），状态符号（🔵/✅/🟣/❌/⚪）全插件唯一源 `src/format.ts statusSymbol()`；create 原 `{id, hygiene}`、close 原 `{number, fromState, toState}` 等旧字段全部保留（只增不删）；batch `results[]` 成功元素同构；create 后零二次查询即可链式 update/close/comment
- close/reopen 幂等语义（#6）：目标态与当前态一致（大小写不敏感）时跳过 state-transitions POST、comment 不投递，返回 `noop: true` 的成功简报（OpBrief 同形状，含 `ref/state/title/urlHint`）；任何批处理聚合计入 succeeded 而非 failed；仅真异常（权限不足/工单不存在等）报错，文案沿用 #4 三级分类。实测依据：OneDev 服务端对同态重复迁移回 HTTP 200+空 body，幂等判定须在客户端做

## [0.1.0] - 2026

### Added

- 由 pi-ts-toolkit 模板生成的初始骨架：register(api) 入口 + greet 示例工具（可删）
- 门禁阶梯 build/check/test/check:deep/gate；toolkit-guard 三断言加载守卫
- skills/docs 分层文档骨架；CI 与 release workflow
