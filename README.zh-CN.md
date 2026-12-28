# pi-onedev

**面向 [Pi](https://pi.dev) 编码代理的 OneDev 集成 —— 十个工具叶覆盖工单、评论、wayfinder 就绪前沿、PR、构建、规划、环境自省、附件、迁移与分支保护设置。**

[English](README.md) · **简体中文**

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node.js ≥ 22](https://img.shields.io/badge/node-%E2%89%A522-339933.svg)](package.json)
[![Pi Package](https://img.shields.io/badge/Pi-Package-blue.svg)](https://pi.dev/packages)

## 是什么

pi-onedev 通过十个 `onedev_*` 工具叶把 Pi 接到 OneDev 服务端：工单生命周期、子母工单树、评论、wayfinder 就绪前沿、PR、构建与日志、迭代与工时、环境自省、附件、迁移与分支保护设置。工具面的唯一真相源是 [src/tool-surface.ts](src/tool-surface.ts) 的 `EXPECTED_ONEDEV_TOOLS`，由 [src/tool-surface-map.ts](src/tool-surface-map.ts) 的 26 个能力槽映射到十个叶**派生**而来。请求经由本地 UDS daemon 与按作用域划分的连接池发出；每个错误都以结构化信封返回，调用方按 `code` 分支而不是读散文。

## 快速开始

把包目录加入 Pi 的 `packages` 列表后重启 Pi：

```json
{
  "packages": ["/绝对路径/pi-onedev"]
}
```

凭据二选一：

```bash
# 1. 配置文件（权限必须 0600）
mkdir -p ~/.pi/agent && cat > ~/.pi/agent/pi-onedev.json <<'EOF'
{
  "defaultAccount": "work",
  "accounts": {
    "work": { "server": "https://onedev.example.com", "token": "<PAT>" }
  }
}
EOF
chmod 600 ~/.pi/agent/pi-onedev.json

# 2. 环境变量（合成 `env` 账号）
export PI_ONEDEV_TOKEN=****        # PI_ONEDEV_SERVER 可选
```

然后直接调用工具，例如 `onedev_issue({action:"list", project:"your-project", state:"Open"})`。账号条目如果配置了 `vaultKey`，token 会按次经 vault CLI 现取（`PI_VAULT_BIN`，默认 `pi-vault-rust get <key>`），不落盘。

## 工具面

| 工具 | Tier | 覆盖范围 |
| --- | --- | --- |
| `onedev_issue` | 1 | `get`（`method`：get / get_comments / get_sub_issues / get_parent / get_fields；`include`/`exclude` 裁剪字段族）· `create`（`parentRef`、`subIssues`、`templateKind`、`fields`）· `update`（`descriptionMode`、`descriptionEdits`、`fields`、`targetState`）· `close`（单个 `ref` 或批量 `refs[]`，内置 Map Guard）· `reopen` · `list` · `template` · `claim` · `link` · `search` |
| `onedev_comment` | 1 | `add` / `list`，客户端窗口化（`limit`、`offset`、`order`） |
| `onedev_frontier` | 1 | 就绪前沿查询：非终态、未指派、叶子、无未关闭阻塞依赖，可由 `mapRef` 锚定到某张地图；阻塞轴恒开并下推为服务端 query |
| `onedev_pull` | 2 | PR 只读面：`pullId` 取详情，`query` / `limit` 列列表 |
| `onedev_build` | 2 | 构建面：列表、单条状态（`buildId`）、日志流（`buildId` + `buildLogs:true`）、job 名发现（`jobs:{project, ref?}`）、触发构建（`trigger:{…}` → `POST /job-runs` 两形态，返回 `{buildId}`）、等待（`wait:true` + `waitTimeoutSec`，默认 300 / 上限 1800）、取消（`cancel:true`）、重建（`rebuild:true` + `reason`，默认 `agent rebuild`）、质量报告（`buildId` + `problems:{reportName,severityLevel?}` / `tests:{reportName,artifactPath?}` → `/tod` 两端点） |
| `onedev_plan` | 2 | `iterations`（list / get / schedule / unschedule）· `projects` · `worklog` · `audit` |
| `onedev_meta` | 2 | `context`（whoami / health / config）· `schema`（字段池、link spec、查询 DSL、提交规范） |
| `onedev_attach` | 2 | `{ref}` 清单 · `{ref, attachmentPath}` 上传（`octet-stream`，≤ 64 MB）· `{attachmentUrl, outputPath}` 下载（sha256、体积上限、同源白名单） |
| `onedev_migrate` | 1 | 工单与评论迁移：`dryRun:true`（默认）只读计划；`dryRun:false` 且 `confirm` 精确匹配后 apply |
| `onedev_settings` | 1 | 分支保护读-改-写：`GET` / `POST /projects/{projectId}/setting`，只 splice 目标 pattern 的 `jobNames` / `requireStrictBuilds`；`dryRun:true` 默认、`confirm`（`project:branch`）精确匹配、环境门控 `PI_ONEDEV_ALLOW_SETTINGS_WRITE=1`、快照防并发与回读 `CONFLICT` |

查询语言注意：项目路径必须写全路径并加引号 —— `"Project" is "demo-org/demo-app"`；裸项目名匹配不到任何东西。

## Doctor 命令

`/onedev-doctor` 是用户主动触发的只读全链体检，不把报告发给模型：

```sh
/onedev-doctor              # 检查解析出的默认账号
/onedev-doctor work         # 只检查具名账号
/onedev-doctor --json       # 结构化报告打到 stdout（或写入 $XDG_STATE_HOME/pi-onedev/）
/onedev-doctor --help       # 用法
```

检查顺序：扩展与工具注册面 → 配置与权限 → UDS daemon 握手 → 账号会话与凭据 → 并发与网络状态 → 上游只读 `me`。每项为 `PASS` / `WARN` / `FAIL` / `NOT_RUN`，总分为 `HEALTHY` / `DEGRADED` / `UNHEALTHY`。它不删 socket、不改配置、不输出 token。

## 配置

配置文件：`~/.pi/agent/pi-onedev.json`（权限必须 `0600`），支持多账号与 `defaultAccount`。token 解析顺序：

| 凭据来源 | 触发条件 | 说明 |
| --- | --- | --- |
| 账号条目 `token` | 所选账号带 token | 作为 HTTP Basic 密码发送 |
| 账号条目 `vaultKey` | 无 token 但配置了 `vaultKey` | 按次经 vault CLI 现取，永不落盘 |
| `PI_ONEDEV_TOKEN` | 环境变量存在 | 合成 `env` 账号（`PI_ONEDEV_SERVER` 可选）；显式 `account` 仍优先 |

每个工具都接受可选的 `account` 参数；未知账号名会失败并列出已知账号。配置文件还可带 `states` 别名表，让 `targetState` 接受可读的状态名。

## 文档

- [SPEC.md](SPEC.md) — 工具面契约、语义与验收标准。
- [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) — wayfinder tracker 操作手册。
- [docs/agents/onedev.md](docs/agents/onedev.md) — agent 深水区操作手册。
- [docs/agents/instance-bootstrap.md](docs/agents/instance-bootstrap.md) — 实例初始化清单。
- [skills/pi-onedev/SKILL.md](skills/pi-onedev/SKILL.md) — 随包分发的 Pi 技能与参考文档。
- [CONTEXT.md](CONTEXT.md) — 全站共用的领域词汇表。
- [CONTRIBUTING.md](CONTRIBUTING.md) — 基本规则、开发回路与 PR 期望。
- [SECURITY.md](SECURITY.md) — 漏洞上报方式与受理范围。
- [CHANGELOG.md](CHANGELOG.md) — 发布历史。

## 硬边界

- **只回结构化失败**：所有工具失败统一为 `{status, code, message, hint?}`，code 为九选一 —— `AUTH`、`NOT_FOUND`、`REF_AMBIGUOUS`、`VALIDATION`、`STATE_TRANSITION`、`CONFLICT`、`WIRE_HYGIENE`、`UPSTREAM`、`UNKNOWN`。
- **不静默降级**：实例缺少 link spec 或 wire 体畸形时显式报错并附 hint，绝不退回未过滤或猜测的结果。
- **写闸门**：迁移默认 `dryRun:true`，需精确匹配 `confirm` 才 apply；`update` 拒绝终态目标，关单入口只留 `close`。
- **幂等重试**：目标态已是当前态的 close / reopen / update 直接返回 `{noop: true}`，不发请求。
- **秘密不泄漏**：token、`Authorization` 头与 vault 输出在每条错误路径和 doctor 报告中都做遮蔽。
- **文档受守卫**：`docs-tool-names` 与 `doc-action-teaching` 守卫保证文档里出现的工具名与 action 与注册面一致。

## 许可

MIT — 见 [LICENSE](LICENSE)。
