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

## 何时用

- 用户提及 OneDev / issue / PR / 构建 / 迭代 / wayfinder 地图推进 → 用 `onedev_*` 工具，勿用通用 HTTP 猜测。
- wayfinder 工作流：`onedev_ready`（找 frontier）→ `onedev_issues`（claim/推进）→ `onedev_links`（建阻塞/父子）→ `onedev_assignees`（认领）。

## 何时不用

- 仅讨论/提问、不涉及实际 OneDev 操作 → 不调工具。
- 项目自带能力可答（git 状态、本地文件、纯代码问题）→ 用项目工具，onedev 只管服务器侧状态。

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

## 凭证边界（AI 无感知）

- 密钥由 **pi-vault-rust** 管理（系统 keyring 持有，`get <key>` 进程边界现取），**AI 不接触明文、不引导用户贴 token**。
- 凭证自动解析：账号已配置（token 或 vaultKey）则静默可用；解析失败/401/AUTH → **提示用户检查配置**（`~/.config/pi-onedev/config.json` 或 /vault 面板），AI 不自作主张处理凭证。
- 所有输出经脱敏：任何错误路径不回显 token/secret。

## 失败分支速查（结构化信封 `{status, code, message, hint?}`）

| code | 含义 | 动作 |
| --- | --- | --- |
| `AUTH` | 401 凭证无效/缺失 | 提示用户检查账号配置，不重试 |
| `NOT_FOUND` | 404 资源不存在 | 核对 `projectPath#N`、项目路径、id |
| `VALIDATION` | 400 参数/语法错 | 按 message 修正参数（如 search 双引号） |
| `STATE_TRANSITION` | 406 非法状态流转 | 用 hint 附的候选状态名 |
| `CONFLICT` | 409 并发冲突 | claim 争用：返持有人，不覆盖 |
| `UPSTREAM` | ≥500 server 故障 | 重试一次；仍败 → 报告，不猜测 |
| `REF_AMBIGUOUS` | 裸引用无法定位 | 补 `project` 参数或用完整 `"path#N"` |
| `UNKNOWN` | 未分类 | 按 message 处理，不臆断 |

成功侧单操作返 OpBrief（`ref/number/state/title/urlHint/...`）零回查续链。
