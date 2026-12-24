# pi-onedev

OneDev 集成扩展 for [Pi](https://pi.dev/) —— **9 个工具叶**（`onedev_issue` / `onedev_comment` / `onedev_frontier` / `onedev_pull` / `onedev_build` / `onedev_plan` / `onedev_meta` / `onedev_attach` / `onedev_migrate`）覆盖工单生命周期、子母工单树、评论留痕、wayfinder 就绪前沿、PR / 构建 / 迭代排期 / 工时审计 / 环境自省与附件。工具面的唯一真相源是 [src/tool-surface.ts](src/tool-surface.ts) 的 `EXPECTED_ONEDEV_TOOLS`（由 [src/tool-surface-map.ts](src/tool-surface-map.ts) 的 25 槽 → 9 叶判决**派生**，不手写第二份）。

[![Pi Package](https://img.shields.io/badge/Pi-Package-blue)](https://pi.dev/packages)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
![Node](https://img.shields.io/badge/node-%E2%89%A522-brightgreen)

## Features

- **9 叶唯一注册面**（25 能力槽，`pi-onedev#214` 起 + 第 9 叶 migrate）：`onedev_issue`（10 槽：生命周期＋子母工单树＋认领/关系边/检索）/ `onedev_comment`（4 槽：ADR、反证、门禁证据留痕）/ `onedev_frontier`（1 槽：wayfinder 就绪前沿）/ `onedev_pull`（1 槽：PR）/ `onedev_build`（1 槽：构建 + 日志）/ `onedev_plan`（4 槽：迭代 / 项目 / 工时 / 审计）/ `onedev_meta`（2 槽：context / schema 自省）/ `onedev_attach`（1 槽：附件上传 / 清单 / 下载）/ `onedev_migrate`（1 槽：工单/评论迁移 dry-run 计划 + confirm 闸门 apply）。旧的 act 聚合工具与 ready 旧名**硬切退场**（`pi-onedev#214`，不留 alias：别名会造出第二条路径到同一意图）
- **认领防竞争**：`onedev_issue({action:"claim"})` 走 check→set→verify 三步，争用时返回持有人而非静默失败（`pi-onedev#213` 从旧 act 聚合工具回并：工单域的写入住在工单工具里）
- **frontier 查询**：`onedev_frontier` 直达「非终态＋未指派＋叶子＋无开放阻塞」前沿（wayfinder 核心操作）；阻塞轴**恒开且由服务端判定**（默认 link 名 `Blocked By`，没有关闭口子；实例没配该 spec 时结构化报错点名缺哪个，绝不退回未过滤集合），`mapRef` 把前沿锚定到某张地图
- **子母工单一等公民**：建票即挂边——`parentRef` 直挂父工单、`subIssues` 批量派生；读树用 `method:"get_sub_issues"` ＋ `depth:"all"`（真递归，超节点预算回 `truncated:true`）
- **成批与留痕**：`close` 接受 `refs[]` 批量关闭并内置 Map Guard（防服务端工作流连带误关父地图），流转可带评论留痕；评论读取客户端窗口化（`limit` / `offset` / `order`）
- **阻塞语义**：Blocks N:N link spec（specId 见各仓 `docs/agents/issue-tracker.md`），方向性入边阻断（blocker 恒置 source，blocked 恒置 target）
- **懒加载文档**：工具 description 指路 `docs/agents/issue-tracker.md` / `docs/agents/onedev.md`，agent 按需读取不常驻上下文
- **文档不得教不存在的工具**：`test/guards/docs-tool-names.guard.test.ts` 全量抽取 `README.md` / `SPEC.md` / `docs/agents/issue-tracker.md` 里每一个 `onedev_*` 名并与 `EXPECTED_ONEDEV_TOOLS` 求成员资格（`#93` 立、`#100` 扩域到本文与 SPEC）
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

然后直接对话调用，例如：`onedev_issue({action:"list", project:"infra", state:"Open"})`。

## 工具面

| 工具 | Tier | 用途 |
| --- | --- | --- |
| `onedev_issue` | 1 | `get`（`method` 选读法：get / get_comments / get_sub_issues / get_parent / get_fields；`include`/`exclude` 裁剪字段族）· `create`（`parentRef` 直挂父票、`subIssues` 批量派生、`templateKind` 模板回填、`fields` 工单字段）· `update`（`descriptionMode` ＋ `descriptionEdits` 锚点外科编辑 ＋ `fields` 工单字段（Type/Priority/Build/Assignees，写后回读校验）＋ `targetState` 状态流转（真名或 `states` 别名，回读告警））· `close`（单个 `ref` 或批量 `refs[]`，内置 Map Guard）· `reopen` · `list` · `template` · `claim`（可选 `start:true` 认领后切到 `states.inProgress`，流转失败只告 `stateWarning`）· `link`（add / list / remove）· `search`（DSL 检索；与 `list` 同一条读路径、同一信封） |
| `onedev_comment` | 1 | `add` / `list`（窗口化：`limit` / `offset` / `order`） |
| `onedev_frontier` | 1 | 非终态＋未指派＋叶子＋无阻塞 frontier；阻塞轴恒开且下推（默认 link 名 `Blocked By`，`blockingLinkNames` 可覆盖），`mapRef` 锚定到某张地图；**全部判据（含阻塞）下推为服务端 query（零 per-issue 跟单；地图锚定路径 = 前沿 1 次 + 嵌套容器探测 1 次，递归时每容器 +2，只随容器数增长、不随票数增长）**；`depth`（默认 1 / `"all"`）决定下潜层数，**非递归时若锚点下还有容器票必给 `nestedContainers` 警告，绝不静默返回空集**；另支持 `titlePrefix` / `query` / `closedStates` 服务端过滤 |
| `onedev_pull` | 2 | PR 读取面（单动作叶，无 action 开关）：`pullId` 取详情或 `query`/`limit` 列列表（信封带 `returned`/`truncated`/`nextOffset`） |
| `onedev_build` | 2 | 构建面（单动作叶）：列表 / 单条状态（`buildId`）/ 日志流（`buildId` + `buildLogs:true`） |
| `onedev_plan` | 2 | 规划与流水（4 槽，action 开关）：`iterations`（含排期 schedule/unschedule）· `projects` · `worklog`（工时）· `audit`（变更时间线） |
| `onedev_meta` | 2 | 环境与契约自省（2 槽）：`context`（whoami / health / config）· `schema`（字段池 / link spec / 查询 DSL / 提交规范） |
| `onedev_attach` | 2 | 附件面（单动作叶，取值子形状）：`{ref}` 回取清单 / `{ref, attachmentPath}` 上传 `octet-stream`（≤64MB）/ `{attachmentUrl, outputPath}` 下载落盘（64MiB 限流+sha256） |
| `onedev_migrate` | 1 | 工单/评论迁移（单动作叶）：`dryRun:true`（默认）只读计划；`dryRun:false` + `confirm` 精确匹配后 apply；comment scope `deleteSource` / `tombstone`（默认 false，仅 `tombstone:true` 先写墓碑再硬删） |

查询语言注意：项目路径必须全路径加引号（`"Project" is "infra"`），裸名匹配不到。

## 用户命令 `/onedev-doctor`

用户主动触发的**只读全链体检**（不是 Agent 工具，也不把报告发给模型）：

```sh
/onedev-doctor              # 检查当前解析账号
/onedev-doctor work         # 只检查具名账号（不遍历触发其它账号的凭证）
/onedev-doctor --json       # 与文本同源的结构化报告：`pi -p` 打到 stdout；TUI 写入
                            #   $XDG_STATE_HOME/pi-onedev/doctor-<ts>.json（回退 /mnt/tmp/）并通知路径
/onedev-doctor --help       # 用法
```

- 分层检查：扩展与四工具注册面 → 配置（路径/0600/解析/账号/server）→ UDS 与 daemon（目录 0700、socket 0600、hello 的协议版本/instanceId/uptime）→ 账号会话与凭证来源 → 并发与网络（活动/等待、连接池、队列、me single-flight、最近错误阶段）→ 上游只读 `me`；
- 每项 PASS / WARN / FAIL / NOT_RUN，总分 HEALTHY / DEGRADED / UNHEALTHY（后者 = 默认账号无法完成基本认证读取）；单项有界，失败不阻断其余安全项；
- 协议观测三件分开呈现：`protocolViolations`（违规）、`evictedLateCount`（**被挤出保留窗口后仍属合法**的晚到帧）、`evictedOverflowed`（窗口溢出 latch）。窗口溢出后 `protocolViolations` **可能**含合法晚到帧，报告会写明这是可能性而非精确归因；
- 生命周期边界：daemon 未运行时走标准 JIT 体检并**显著标注「由 doctor 启动」**；已在运行时只做只读握手与状态查询（**不续租**）；不删 socket、不改配置、不改权限、不 invalidate、不 reload、不调池参数；
- 安全：不输出 token / Authorization / vault 返回内容 / 秘密哈希 / 完整请求正文。

## 傻瓜化设计（面向 LLM）

本扩展的返回消息以大语言模型为一等读者：能结构化的不靠散文，让 LLM 一读就知道「发生了什么、下一步做什么」。

### 傻瓜化操作

- **统一操作简报（OpBrief）**：单操作成功即返 `ref/number/state/title/urlHint/webUrl/oneLiner`，调用方零回查续链。
- **批量聚合**：`onedev_issue({action:"close"})` 接受 `refs[]`，统一返 `{total, succeeded, failed, results}`，部分失败不中断其余，失败项自带 `{ref, code?, message}`。
- **幂等 noop**：close/reopen/update(targetState) 目标态已是当前态时直接成功返 `{noop: true, ...}`（不发请求）——重试安全。
- **状态流转面（#156）**：`update({targetState})` 能切到**任意非终态**（`In Progress` / `In Review` / 自定义），收真名或 config `states` 别名。两条零 HTTP 硬约束：终态目标被拒（关单入口只允许 `close`，否则 Map Guard 可被绕过）、comment 无 targetState 被拒（update 没有独立评论通道）。流转后**回读**：被实例自动流转改写 ⇒ `stateWarning`（不静默）；**有子票的票**另带 `derivationWarning`（实例里父票状态由子票派生，手工设置可能被覆盖）；**有父票的票（子票）**另带 `parentWarning` 且**点名父票 web 引用**（`path#number`；为它多花 1 次 GET——`internal id` 对人不可读；该 GET 失败则退回 internal id 并注明解析失败，流转不失败）。两个方向共用同一次 links GET，预算：不带 `targetState` 0 次 / 带且无父票 1 次 / 带有父票 2 次。`claim({start:true})` 认领后自动切 `states.inProgress`，且失败分离（`claimed:true` + `stateWarning`）。
- **认领防竞争**：claim 走 check→set→verify 三步，争用时返回持有人与时间而非静默覆盖。
- **写入卫生（text-hygiene）**：create/update/comment 发 REST 前自动把字面转义（字面反斜杠 n、t 等，代码段内除外）修复为真实字符，提示经结果的 `hygiene` 字段回报；疑似乱码只告警不阻断。
- **标量体直发＋WIRE_HYGIENE 断言**：description/title 等标量端点字符串体原样上送（OneDev 逐字存储）；发送前检测到二次 JSON 编码特征（引号开头＋字面转义换行）即拒发报 `WIRE_HYGIENE`——bug 级异常绝不静默修。
- **状态流转防呆**：close / reopen / update 在目标态未命中转换规则（HTTP 406）时，错误 hint 列出候选状态名（`states` 别名表 + `closedStates` + `reopenState`，不掺 stock 四态），LLM 无需瞎猜。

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
| [src/index.ts](src/index.ts) | register(api) 接线；4 个工具的注册顺序 ＋《OneDev 施工闭环宪法》段注入 |
| [src/tools/](src/tools/) | 一个工具一个文件：`register<Name>Tool(api)` 装 name/label/description/parameters/execute |
| [src/tool-surface.ts](src/tool-surface.ts) | 工具面唯一真相源（`EXPECTED_ONEDEV_TOOLS` ＋ `diffToolSurface`）；文档守卫与注册面守卫都对齐它 |
| [src/tool-params.ts](src/tool-params.ts) | 跨工具参数 schema 工厂（typebox 运行时 import 的唯一入口） |
| [src/tool-runtime.ts](src/tool-runtime.ts) | 跨工具执行横切：`makeClient`（凭据）/ `run`（错误信封）/ `stateConfig` |
| [src/issues.ts](src/issues.ts) | issue ops 门面（对外导入路径）；实现按生命周期阶段在 [src/issues/](src/issues/) |
| [SPEC.md](SPEC.md) | 工具面规格与验收标准 |
| [test/toolkit-guard.test.ts](test/toolkit-guard.test.ts) | 三断言加载守卫（retrofit 强制恢复集） |
| [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) | wayfinder canonical tracker 操作手册（工具面 ＋ 踩过的硬事实） |
| [docs/agents/onedev.md](docs/agents/onedev.md) | agent 操作手册（深水区细节） |

## Troubleshooting

- **`no config file at … and no PI_ONEDEV_TOKEN set`**：按 Quick Start 二选一配凭据。
- **查询匹配不到任何项目**：项目路径要用全路径且值加引号。
- **claim 报 contention**：工单已被他人持有，返回值里带持有人和时间，勿重试循环。
- **`/onedev-doctor` 某段 FAIL**：按该项的 `code`/`hint` 行动（credential ⇒ 修凭证；connect/response ⇒ 查网络或上游；config ⇒ 改配置）。报告只是诊断，不修任何东西。

## 升级与迁移

从旧脚手架或手工项目升级到本模板标准：见 [RETROFIT.md](RETROFIT.md)
（或直接调用 pi-ts-toolkit 的 `retrofit_ts_extension` 工具）。

## License

MIT — 见 [LICENSE](LICENSE)。
