# 真机验收指南（在**新 pi TUI 会话**里直接跑，默认运行时）

形态：**dogfood**。你（用户）新开一个 pi TUI 会话，环境变量带 `JITI_FS_CACHE=false` 让插件缓存重建；
该会话里的 agent 用**原生工具面**（`onedev_*` / `codemode` / `/onedev-doctor`）在**默认运行时**上跑，
不隔离 `XDG_RUNTIME_DIR`、不起 `pi` 子进程、不自己造 daemon。

> 为什么不能只跑 vitest：vitest 每条用例都会自己关连接、自己造 daemon。
> `pi-onedev#180`（用完工具后进程不退出）就是六轮门禁 + A1 都没抓到、只有真进程能暴露的形态。

## 0. 判定口径

- **每一个场景都要有原始输出**落到文件（见 §3），不许只写「通过」。
- 「默认运行时」= `${XDG_RUNTIME_DIR:-/run/user/$(id -u)}` 下 `pi-onedev/daemon.sock`；**不要**给它加隔离前缀。
- 只测**只读/无副作用**的动作；不要用真实账号跑写操作（评论/关单/建票）。

## 1. 会话就绪（在 TUI 里让 agent 做）

```bash
REPO=<home>/Workspace/gitea/github/AI/AGENT/PI/PLUIN/pi-onedev
RUN=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/pi-onedev
echo "dist: $(sha256sum $REPO/dist/index.js)"
echo "dist mtime: $(stat -c %y $REPO/dist/index.js)"
echo "HEAD: $(git -C $REPO log -1 --format=%H)"
echo "runtime dir: $RUN"; ls -la "$RUN" 2>/dev/null
cat "$RUN/daemon.lock" 2>/dev/null; cat "$RUN/daemon.state.json" 2>/dev/null
```

- **如果 lock/state 的 `startedAt` 早于 dist 的 mtime** ⇒ 现在跑的是**旧 daemon**（旧代码）。
  让 agent 执行 `kill -TERM <lock.pid>`，然后**随便调一次工具**触发 JIT —— 新 daemon 才是新构建。
  记录重建前后的 `instanceId`（这就是 T6 的一半证据）。

## 2. 场景（TUI 里用自然语言驱动；每项都要落盘）

### T1 四个工具面原生可用
让 agent 依次调用并**原样贴回**结果摘要：
1. `onedev_ready(mapRef="pi-onedev#163")`
2. `onedev_issue(action="get", ref="pi-onedev#180", include=["counts"])`
3. `onedev_comment(action="list", ref="pi-onedev#180", limit=1)`
4. `onedev_act(action="context", contextAction="whoami")`

- 期望：四条都**真实返回**（不是 mock、不是「工具不存在」），四条工具名与参数与文档一致。
- 记录：每条的原始文本（截断到首 20 行也可，但要保留关键字段）。

### T2 Codemode 走同一个客户端
让它用 `codemode` 里的 `tools.onedev_ready({mapRef:"pi-onedev#163"})` 调一次。
- 期望：与 T1.1 同一份结果形态；说明沙箱路径也走同一个 UDS 客户端。
- 记录：codemode 脚本原文 + 返回。

### T3 daemon 形态与权限（默认路径）
```bash
stat -c '%a %n' "$RUN" "$RUN/daemon.sock"
cat "$RUN/daemon.state.json"
```
- 期望：目录 **700**、socket **600**；state 含 `instanceId/pid/protocolMajor/protocolMinor/serverVersion/phase/connections/activeRequests`。
- **记下 `instanceId`**（T4 要用）。

### T4 跨会话复用（本图 Destination 的真机证据）
1. 保持当前会话不动，**另开第二个 pi TUI 会话**（同样 `JITI_FS_CACHE=false`）。
2. 在新会话里让它调一次 `onedev_ready`。
3. 两个会话各自 `cat "$RUN/daemon.lock"`。

- 期望：两次的 **`instanceId` 与 `pid` 完全相同**，且 `pgrep -cf 'dist/daemon/main.js'` 没有增加。
- 这是「多 Pi 进程共享同一账号会话与凭证」的实证；FAIL 就说明复用了假的（各起一个 daemon）。

### T5 取消（Esc 中断，不证明写操作未执行）
1. 让它发起一个**慢查询**（例如 `onedev_issue(action="list", project="ai-proxy-sentinel", limit=100)`，或让它先跑一个会等上游的调用）。
2. 请求还在进行时，你在 TUI 里按 **Esc** 中断。
3. 立刻 `cat "$RUN/daemon.state.json"` 看 `activeRequests`。

- 期望：`activeRequests` 回到 0；中断呈现为**结构化取消**（`CANCELLED`）而不是 `fetch failed`。
- 记录：中断前后的 state 两次快照 + agent 报告的错误码。

### T6 daemon 崩溃后自愈
```bash
kill -9 $(python3 -c "import json;print(json.load(open('$RUN/daemon.lock'))['pid'])")
sleep 1; test -S "$RUN/daemon.sock" && echo "陈旧 socket 仍在（预期）"
```
- 然后在 TUI 里**再调一次** `onedev_ready`。
- 期望：正常返回；`daemon.lock` 的 `instanceId` **已变新**（新 JIT），你**没有**手动删 socket。

### T7 `/onedev-doctor`（在 TUI 里敲斜杠命令）
依次敲，并把输出原文贴回：
1. `/onedev-doctor` → 分层报告，逐项 `PASS/WARN/FAIL/NOT_RUN`，末行三态之一
2. `/onedev-doctor --json` → 与文本**同源**（逐项 status 一致）
3. `/onedev-doctor --help`
4. `/onedev-doctor --bogus` → **响亮报错**（不是静默忽略）

**不续租**：1 之前与之后各存一次 `cat "$RUN/daemon.state.json"`；`updatedAt` 必须继续往前走、uptime 单调（doctor 不能重置闲置计时）。
> 注意：`/onedev-doctor` 的报告走 `ui.notify`，在 `pi -p` 里看不到；所以这项**只能**在 TUI 里验。

### T8 秘密不出现在观测面
```bash
# 你账号 token 的前 6 位（只为检索用，别写全）
grep -rF "<token 前 6 位>" "$RUN" 2>/dev/null | head -3 || true
```
- 期望：**0 命中**（`state.json` / lock / doctor 文本与 JSON 都不得出现 token 或可逆指纹）。

### T9（可选）配置换代：同 mtime 同尺寸只改内容
只有在愿意动真实配置时才做：备份 → 改 token 内容但保持**字节长度与 mtime 不变** → `/onedev-doctor --json` 对比 `sessionGeneration`。
- 期望：代际变化（而不是沿用旧缓存）。做完立刻恢复备份。

## 3. 结果输出文件（硬要求）

```bash
TS=$(date -u +%Y%m%dT%H%M%SZ); OUT=/mnt/tmp/live-test/pi-tui-$TS
mkdir -p "$OUT"; echo "$OUT"
```

必须产出（缺一项视为未完成）：

| 文件 | 内容 |
| --- | --- |
| `$OUT/report.md` | §4 的模板逐项填写 |
| `$OUT/env.txt` | `date -u`、`node -v`、`pi --version`、`sha256sum dist/index.js`、`HEAD`、`uname -a` |
| `$OUT/T1-*.log … T8-*.log` | 每个场景的**原始**输出（工具返回 / bash 输出 / doctor 文本与 JSON） |

## 4. 报告模板（`$OUT/report.md`）

```markdown
# pi-onedev 真机验收（TUI dogfood）— <TS>

- dist: `sha256 <...>`，mtime <...>，HEAD <...>
- 运行时：`<XDG_RUNTIME_DIR 或 /run/user/1000>/pi-onedev`
- 起始 daemon: instanceId <...> / pid <...> / startedAt <...>
- 判定：每项需「观测符合期望」；超时/工具不存在/各起一个 daemon 一律 FAIL。

| # | 场景 | 期望 | 实测（原文摘要） | 结论 |
|---|---|---|---|---|
| T1 | 四工具面原生可用 | 四条真实返回 |  |  |
| T2 | Codemode 同客户端 | 与 T1.1 形态一致 |  |  |
| T3 | 形态与权限 | 700 / 600 / 字段齐 |  |  |
| T4 | 跨会话复用 | instanceId+pid 两次相同 |  |  |
| T5 | Esc 取消 | activeRequests 归零 + CANCELLED |  |  |
| T6 | kill -9 自愈 | 新 instanceId，答案正常 |  |  |
| T7 | doctor 四用例 + 不续租 | 同源 / 报错响亮 / updatedAt 单调 |  |  |
| T8 | 秘密 0 命中 | 0 |  |  |

## 结论
- PASS: <n>/8
- FAIL 项：贴日志路径 + 首行错误
```

## 5. 收尾

- **不要**删 `daemon.sock`、**不要**为了干净去 kill 你自己日常会话的 daemon（除非 T6 就是那一项）。
- 实验若有额外起的会话，正常退出即可；daemon 会在 15 分钟无客户端且无在途请求后自行退出（`#166`）。
