# pi-onedev

OneDev 集成扩展 for [Pi](https://pi.dev/) —— 11 个工具覆盖身份、项目、issue 全生命周期、PR、构建、搜索与 wayfinder frontier 查询。

[![Pi Package](https://img.shields.io/badge/Pi-Package-blue)](https://pi.dev/packages)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
![Node](https://img.shields.io/badge/node-%E2%89%A522-brightgreen)

## Features

- **11 工具全家桶**：`onedev_context` / `projects` / `issues` / `comments` / `assignees` / `links` / `pulls` / `builds` / `search` / `ready` / `iterations`（v2 候选，只读）
- **认领防竞争**：`onedev_assignees claim` 走 check→set→verify 三步，争用时返回持有人而非静默失败
- **frontier 查询**：`onedev_ready` 直达 open + 未指派 + 无开放阻塞的工单前沿（wayfinder 核心操作）
- **批量感知**：issues / comments / links 批量接口返回逐项成败清单
- **阻塞语义**：Blocks N:N link spec（specId 见各仓 `docs/agents/issue-tracker.md`），方向性入边阻断（blocker 恒置 source，blocked 恒置 target）
- **懒加载文档**：`docs/agents/onedev.md` 由工具 description 指路，agent 按需读取不常驻上下文
- **符合 pi-ts-toolkit 标准**：verify L1 PASS，toolkit-guard 三断言守卫

## 安装（本地路径包）

把本目录挂进 pi 的 `packages` 列表后重启 pi 即可：

```json
{
 "packages": ["/绝对路径/pi-onedev"]
}
```

## Quick Start

凭据二选一：

```bash
# 方式一：配置文件（权限必须 0600）
mkdir -p ~/.config/pi-onedev && cat > ~/.config/pi-onedev/config.json <<'EOF'
{ "defaultAccount": "carcoonzyk", "accounts": { "carcoonzyk": { "server": "https://www.onedev.test", "token": "…" } } }
EOF
chmod 600 ~/.config/pi-onedev/config.json

# 方式二：环境变量（合成临时账号）
export PI_ONEDEV_TOKEN=…        # 可选 PI_ONEDEV_SERVER
```

然后直接对话调用，例如：`onedev_issues({action:"list", project:"infra", state:"Open"})`。

## 工具面

| 工具 | 用途 |
| --- | --- |
| `onedev_context` | whoami / health / config 连接上下文 |
| `onedev_projects` | list / get / create（返回 cloneUrl） |
| `onedev_issues` | list / get / create / update / **transition** / close（批量 `refs[]`）/ reopen |
| `onedev_comments` | add / list（批量感知） |
| `onedev_assignees` | get / set / clear / **claim**（防竞争） |
| `onedev_links` | add / list / remove（Sub Issues / Related / Blocks） |
| `onedev_pulls` | list / get（v1 只读） |
| `onedev_builds` | list / get / logs |
| `onedev_search` | OneDev 查询语言全文搜 |
| `onedev_ready` | 非终态＋unassigned＋叶子-only＋无阻塞 frontier；`mapRef` 锚定到某张地图（单条 query，恒 1 请求），另支持 `titlePrefix` / `query` 服务端过滤 |
| `onedev_iterations` | 迭代只读 list/get（v2 候选；startDay/dueDay 为 epoch days） |

查询语言注意：项目路径必须全路径加引号（`"Project" is "infra"`），裸名匹配不到。

## 傻瓜化设计（面向 LLM）

本扩展的返回消息以大语言模型为一等读者：能结构化的不靠散文，让 LLM 一读就知道「发生了什么、下一步做什么」。

### 傻瓜化操作

- **统一操作简报（OpBrief）**：单操作成功即返 `ref/number/state/title/urlHint/webUrl/oneLiner`，调用方零回查续链。
- **批量聚合三件套**：issues.close 接受 `refs[]`、comments/links 批量感知——统一返 `{total, succeeded, failed, results}`，部分失败不中断其余，失败项自带 `{ref, code?, message}`。
- **幂等 noop**：close/reopen/transition 目标态已是当前态时直接成功返 `{noop: true, ...}`（不发请求），聚合计入 succeeded——重试安全。
- **认领防竞争**：claim 走 check→set→verify 三步，争用时返回持有人与时间而非静默覆盖。
- **写入卫生（text-hygiene）**：create/update/comment 发 REST 前自动把字面转义（字面反斜杠 n、t 等，代码段内除外）修复为真实字符，提示经结果的 `hygiene` 字段回报；疑似乱码只告警不阻断。
- **标量体直发＋WIRE_HYGIENE 断言**：description/title 等标量端点字符串体原样上送（OneDev 逐字存储）；发送前检测到二次 JSON 编码特征（引号开头＋字面转义换行）即拒发报 `WIRE_HYGIENE`——bug 级异常绝不静默修。
- **状态流转防呆**：`transition` 在目标态未命中转换规则（HTTP 406）时，错误 hint 列出候选状态名，LLM 无需瞎猜。

### 傻瓜化通知

- **错误结构化信封**：所有工具失败统一输出 `{status, code, message, hint?}`——按 code 字段可靠分支，message 人读中文，hint 给下一步建议。
- **九枚举 code**：`AUTH` / `NOT_FOUND` / `REF_AMBIGUOUS` / `VALIDATION` / `STATE_TRANSITION` / `CONFLICT` / `WIRE_HYGIENE` / `UPSTREAM` / `UNKNOWN`。
- **hint 必配五场景**：ref 解析失败附正确形状示例；STATE_TRANSITION 附候选状态名；AUTH 指向凭据检查路径；VALIDATION 附修正后的调用示例；批量部分失败每项自带原因（不让 LLM 反推）。
- **成功侧三约定**：单操作＝OpBrief、批量＝聚合三件套、幂等＝noop 标记——不加全局信封包裹（嵌套噪音反而伤 LLM）。

## 配置

配置文件 `~/.config/pi-onedev/config.json`（权限必须 0600，多账号 + defaultAccount）。
凭据解析链（按优先级，基准 = `src/config.ts` + `src/vault.ts` + `src/tool-runtime.ts makeClient()`）：

| 凭据来源 | 触发条件 | 说明 |
| --- | --- | --- |
| 账号条目 `token` | 指定/默认账号带 token | 直接用作 HTTP Basic 密码 |
| 账号条目 `vaultKey` | 账号无 token 但有 vaultKey | 经 `pi-vault-rust get <key>` 现取密钥，不落盘、不经配置文件持久化 |
| 环境变量 `PI_ONEDEV_TOKEN` | 设置时覆盖 defaultAccount | 合成临时账号 `env`，可选 `PI_ONEDEV_SERVER`；显式 `account` 参数仍优先于 env |

`vaultKey` 与 `token` 平级（账号必须二选一），pi-vault-rust 接线已是现实而非预留。

## 目录导览

| 路径 | 用途 |
| --- | --- |
| [src/index.ts](src/index.ts) | register(api) 接线；11 个工具注册面的调用顺序 |
| [src/tools/](src/tools/) | 一个工具一个文件：`register<Name>Tool(api)` 装 name/label/description/parameters/execute |
| [src/tool-params.ts](src/tool-params.ts) | 跨工具参数 schema 工厂（typebox 运行时 import 的唯一入口） |
| [src/tool-runtime.ts](src/tool-runtime.ts) | 跨工具执行横切：`makeClient`（凭据）/ `run`（错误信封）/ `stateConfig` |
| [src/issues.ts](src/issues.ts) | issue ops 门面（对外导入路径）；实现按生命周期阶段在 [src/issues/](src/issues/) |
| [SPEC.md](SPEC.md) | 工具面规格与验收标准 |
| [test/toolkit-guard.test.ts](test/toolkit-guard.test.ts) | 三断言加载守卫（retrofit 强制恢复集） |
| [docs/agents/onedev.md](docs/agents/onedev.md) | agent 操作手册 |

## Troubleshooting

- **`no config file at … and no PI_ONEDEV_TOKEN set`**：按 Quick Start 二选一配凭据。
- **查询匹配不到任何项目**：项目路径要用全路径且值加引号。
- **claim 报 contention**：工单已被他人持有，返回值里带持有人和时间，勿重试循环。

## 升级与迁移

从旧脚手架或手工项目升级到本模板标准：见 [RETROFIT.md](RETROFIT.md)
（或直接调用 pi-ts-toolkit 的 `retrofit_ts_extension` 工具）。

## License

MIT — 见 [LICENSE](LICENSE)。
