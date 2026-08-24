---
name: onedev
description: pi-onedev 技能入口——何时用、工具速查、硬规则与深读分层（≤100 行硬规则）
---

# pi-onedev

## 它是什么

Pi Coding Agent 扩展：pi-onedev（由 pi-ts-toolkit 模板生成的 pi 扩展骨架）。

## 何时用我

- 用户请求涉及本插件注册的工具（见下表）时；
- 会话中出现与 `pi-onedev` 相关的报错或配置问题时。

## 工具速查

| 工具 | 用途 | 备注 |
| --- | --- | --- |
| onedev_context | whoami / health / config | 连通性自检；config 不回显 token |
| onedev_projects | list / get / create | 扁平路径（如 `a/b/c`），非 owner/repo |
| onedev_issues | list/get/create/update/close/reopen（批量感知） | 引用用 `"path#N"`；close/reopen 目标态固定为 stock 名 `Closed`/`Open`，实例自定义状态名时失败并附提示（无非 admin 状态查询端点） |
| onedev_comments | add/list（批量感知） | 裸引用需配 `project` 参数 |
| onedev_assignees | get/set/clear/claim | claim 防竞争：写前复查+回读校验 |
| onedev_links | add/list/remove（批量感知） | stock 仅 spec 1=Sub Issues、2=Related；specId>2 以 docs/agents/issue-tracker.md 为准 |
| onedev_pulls | list/get | v1 只读 |
| onedev_builds | list/get/logs | logs 走 `/streaming/build-logs/{id}` 二进制帧流，插件解帧为文本；不支持 offset/count |
| onedev_search | issue query（OneDev 查询语言） | 字段名和值都要双引号 |
| onedev_ready | frontier 组合查询 | open + 未指派 + 无开放阻塞；wayfinder 核心操作 |
| onedev_iterations | 迭代 list/get（只读） | startDay/dueDay 为 epoch days |

详见 docs/agents/onedev.md。

## 使用规则（硬规则）

1. 先读本文件；信息不够再按"深读分层"逐层读，不要一上来翻源码。
2. 调用工具时参数显式给全，不猜路径、不猜账号。
3. 工具报错原样上报用户，同一操作重试不超过 2 次。
4. 涉及删除/覆盖文件的操作，先征得用户同意。

## 深读分层

- L1：本文件（≤100 行硬规则，保持精炼）；
- L2：[references/architecture.md](references/architecture.md) —— 结构与数据流；
- L3：[../../docs/agents/onedev.md](../../docs/agents/onedev.md) —— agent 操作手册。

## 开发命令

```bash
npm run gate        # build → check → test 一键门禁
npm run check:deep  # knip + dpdm 死代码 / 循环依赖
```

## 配置惯例

配置文件位于 `~/.config/pi-onedev/config.json`（权限必须 0600，多账号 + defaultAccount）。
凭据解析链（按优先级）：

1. 显式 `account` 参数指定账号 → 取该账号条目：有 `token` 直接用；否则 `vaultKey` 经
   `pi-vault-rust get <key>` 现取密钥（密钥不写入任何文件）
2. 环境变量 `PI_ONEDEV_TOKEN`（可选 `PI_ONEDEV_SERVER`）→ 合成临时账号 `env`
3. 配置文件 `defaultAccount` 指向的账号（同第 1 条规则）
