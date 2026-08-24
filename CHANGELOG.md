# Changelog

本仓库遵循 [Keep a Changelog](https://keepachangelog.com/) 格式；
版本号通过手动编辑此处 + 打 tag 发布（单包仓库，不引入 changesets）。

## [Unreleased]

### Fixed

- `onedev_ready`：阻塞判断改为方向性——仅入边（target 为当前工单且 source 仍 Open）算被阻塞；作为 Blocks 边的 source 不再误判为 not-ready（#2）

### Added

- 写入防呆（text-hygiene）：`onedev_issues` / `onedev_comments` 所有 create/update/comment 路径在发 REST 前自动修复字面转义（`\n`/`\r\n`/`\r`/`\t` → 真实字符，代码段内保持原样，双写 `\\n` 不动）；U+FFFD 与双重编码乱码仅中文告警不阻断，notices 经结果的 `hygiene` 字段返回

## [0.1.0] - 2026

### Added

- 由 pi-ts-toolkit 模板生成的初始骨架：register(api) 入口 + greet 示例工具（可删）
- 门禁阶梯 build/check/test/check:deep/gate；toolkit-guard 三断言加载守卫
- skills/docs 分层文档骨架；CI 与 release workflow
