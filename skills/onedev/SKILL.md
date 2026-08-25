---
name: onedev
description: OneDev 集成——issue 增删改查、批量 close、transition 流转、ready frontier、PR 构建搜索迭代（onedev_* 工具速查）
---

# pi-onedev

OneDev＝自托管 DevOps 平台（issue 跟踪 / PR / 构建 / 迭代，REST 挂在 `~api/*` 下）。
pi-onedev＝它的 Pi 集成扩展：注册 11 个 `onedev_*` 工具，密钥经 pi-vault-rust 现取不落盘。
按需深读：[references/architecture.md](references/architecture.md)（结构与数据流）·
[../../docs/agents/issue-tracker.md](../../docs/agents/issue-tracker.md)（wayfinder/Blocks 操作规范）·
[../../docs/agents/onedev.md](../../docs/agents/onedev.md)（操作手册）。

## 工具速查

| 工具 | 用途 | 备注 |
| --- | --- | --- |
| onedev_context | whoami / health / config | 连通性自检；config 不回显 token |
| onedev_projects | list / get / create | 项目是扁平路径（`a/b/c`），非 owner/repo |
| onedev_issues | list / get / create / update / **transition** / close（批量 `refs[]`）/ reopen | 引用一律 `"path#N"`；close 批量返 `{total,succeeded,failed,results}`，幂等 noop 计入 succeeded；update 可 `descriptionMode:"append"`；406 时 hint 附候选状态名 |
| onedev_comments | add / list（批量感知） | 裸引用需配 `project` 参数 |
| onedev_assignees | get / set / clear / **claim** | claim 防竞争：写前复查＋回读校验，争用返持有人 |
| onedev_links | add / list / remove | stock 仅 spec 1=Sub Issues、2=Related；Blocks specId 以各仓 docs/agents/issue-tracker.md 为准，勿硬编码 |
| onedev_pulls | list / get | v1 只读 |
| onedev_builds | list / get / logs | logs 为二进制帧流解码，不支持 offset/count |
| onedev_search | issue query（OneDev 查询语言） | 字段名和值都要双引号 |
| onedev_ready | frontier 组合查询 | 非终态（closedStates 配置）＋未指派＋无开放阻塞；支持 `titlePrefix`/`query` 服务端过滤；wayfinder 核心操作 |
| onedev_iterations | 迭代 list / get（只读） | startDay/dueDay 为 epoch days |

所有失败统一结构化信封 `{status, code, message, hint?}`——按 code 分支处理，hint 即下一步建议；成功侧单操作返 OpBrief（`ref/number/state/title/urlHint/...`）零回查续链。
