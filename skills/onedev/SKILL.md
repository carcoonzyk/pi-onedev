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
| onedev_context / projects / issues / comments / assignees / links / pulls / builds / search / ready | OneDev 全家桶只读+claim 操作 | 详见 docs/agents/onedev.md |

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

配置文件位于 `~/.pi/agent/onedev.json`（若启用 --with-config flavor）；
机密一律走环境变量 `ONEDEV_TOKEN`，绝不落盘。
