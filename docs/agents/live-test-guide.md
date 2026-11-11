# 真机验收指南（在新 pi 会话的 TUI 里执行）

本指南用于**真实 pi 子进程**验收 pi-onedev 的运行时（UDS daemon、跨会话复用、取消、恢复、doctor）。
它不是 vitest，也不是 A1（A1 已 PASS）；它验的是「宿主机真的用这个插件会怎样」。

> 为什么必须单独跑：vitest 里每条用例都会显式关连接、自己造 daemon；因此像
> `pi-onedev#180`（用完工具后 `pi -p` 永不退出）这类缺陷 **六轮门禁 + A1 全部抓不到**，只有真机进程能暴露。

## 0. 铁律（违反则结论作废）

1. **必须** `JITI_FS_CACHE=false`：否则 pi 会命中旧的插件转译缓存，**跑的是旧 dist**。
2. **必须**用隔离的 `XDG_RUNTIME_DIR`（本指南用 `/mnt/tmp/...`），**绝不**碰 `/run/user/<uid>/pi-onedev`（那是你日常会话的 daemon）。
3. **必须**先 `npm run build`，并记录 `dist/index.js` 的 sha256（报告里要写），确保被验的是当前源码。
4. **只加载本插件**：`-ne -e <repo>/dist`（`-ne` 关掉其它 20 多个扩展，避免互相干扰）。
5. **原始输出必须落盘**，不许在报告里转述、不许改写、不许只写「通过」。

## 1. 结果输出文件（硬要求）

在会话开始时创建（记下 `<TS>`）：

```bash
TS=$(date -u +%Y%m%dT%H%M%SZ); OUT=/mnt/tmp/live-test/$TS
mkdir -p "$OUT" && echo "$OUT"
```

**必须产出**（缺一项即视为未完成）：

| 文件 | 内容 |
| --- | --- |
| `$OUT/report.md` | 下表逐场景填写的 PASS/FAIL + 一行结论（模板见 §4） |
| `$OUT/NN-*.log` | 每个场景的**原始** stdout/stderr/时间输出 |
| `$OUT/env.txt` | `date -u`、`node -v`、`pi --version`、`sha256sum dist/index.js`、`uname -a` |

报告写好后把 `$OUT` 路径贴回给宿主（本会话的 agent）。

## 2. 场景（逐条执行，逐条落盘）

先做前置：

```bash
REPO=<home>/Workspace/gitea/github/AI/AGENT/PI/PLUIN/pi-onedev
cd "$REPO" && npm run build 2>&1 | tee "$OUT/00-build.log"
sha256sum dist/index.js | tee "$OUT/env.txt"
```

运行模板（所有场景共用）：

```bash
RUN_DIR=/mnt/tmp/live-test/run-$S1   # 每个场景一个独立运行时目录
mkdir -p "$RUN_DIR" && chmod 700 "$RUN_DIR"
XDG_RUNTIME_DIR=$RUN_DIR JITI_FS_CACHE=false timeout 120 \
  pi -p --no-session -ne -e "$REPO/dist" "<提示词>" > "$OUT/NN-name.log" 2>&1
echo "exit=$?" | tee -a "$OUT/NN-name.log"
```

### S1 零-op 不启动 daemon（`#166`）
- 提示词：`只回答 1+1=2。不要调用任何工具。`
- 期望：**exit=0，≤10s**；`$RUN_DIR` 下**没有任何 pi-onedev 目录/文件**。
- 判定命令：`ls -la $RUN_DIR`

### S2 单次工具调用后进程能退出（`#180` 墓碑）
- 提示词：`只调用一次 onedev_ready（mapRef=pi-onedev#163），只报 readyCount。`
- 期望：**exit=0，≤30s**（不是被 `timeout` 杀掉的 124）；输出里有一个数字。
- 判定：`grep -c "exit=0"`；**exit=124 或 wall ≥120s ⇒ FAIL**（这正是修复前的形态）。

### S3 跨会话复用（地图 Destination 的核心）
- 用**同一个** `RUN_DIR` 再跑一次，提示词换 `onedev_issue(get, ref=pi-onedev#180)，只报 state。`
- 期望：两次运行后 `$RUN_DIR/pi-onedev/daemon.lock` 的 **`instanceId` 与 `pid` 完全相同**，且 `pgrep -cf dist/daemon/main.js` 未增加。
- 判定：
```bash
cat $RUN_DIR/pi-onedev/daemon.lock   # 对比两次的 instanceId
```

### S4 权限与形态（`#166` §2）
```bash
stat -c '%a %n' $RUN_DIR/pi-onedev $RUN_DIR/pi-onedev/daemon.sock
cat $RUN_DIR/pi-onedev/daemon.lock
```

- 期望：目录 **700**、socket **600**；lock 含 `{pid, instanceId, startedAt, startTicks}`。

### S5 daemon 崩溃后自愈（陈旧 socket）
```bash
PID=$(python3 -c "import json;print(json.load(open('$RUN_DIR/pi-onedev/daemon.lock'))['pid'])")
kill -9 $PID; sleep 1
test -S $RUN_DIR/pi-onedev/daemon.sock && echo "陈旧 socket 仍在（预期）"
```

- 然后**再跑一次 S2 的提示词**。
- 期望：**exit=0**、答案正常、`daemon.lock` 的 `instanceId` **已变新**（新 JIT），无需人工删 socket。

### S6 `/onedev-doctor`（**必须在 TUI 里敲斜杠命令**）
> 实测：`pi -p` 模式下斜杠命令的报告走 `ctx.ui.notify`，**不会出现在 stdout**（命令确实执行了，但看不到报告）。所以 doctor 只能在交互式 TUI 里验。

在同一 TUI 会话里依次敲：
1. `/onedev-doctor` → 期望分层文本报告，每项 PASS/WARN/FAIL/NOT_RUN，末行三态之一（HEALTHY/DEGRADED/UNHEALTHY）
2. `/onedev-doctor --json` → 期望同源 JSON（逐项 status 与文本一致）
3. `/onedev-doctor --help` → 用法
4. `/onedev-doctor --bogus` → **响亮报错**（不得静默忽略）
5. **不续租**：跑 doctor 之前与之后各存一次 `cat $RUN_DIR/pi-onedev/daemon.state.json`，`updatedAt`/uptime 必须**继续单调**（doctor 不得重置 idle 计时）。

把 1/2 的输出**原文**贴进 `$OUT/06-doctor.log`。

### S7 配置换代（同 mtime 同尺寸，只改内容）
```bash
CFG=$RUN_DIR/config.json
printf '%s' '{"defaultAccount":"t1","accounts":{"t1":{"server":"https://www.onedev.test","token":"AAAAAAAAAAAAAAAA"}}}' > "$CFG"
chmod 600 "$CFG"
touch -r "$CFG" /tmp/ref 2>/dev/null; MT=$(stat -c %Y "$CFG"); SZ=$(stat -c %s "$CFG")
# 只把 token 换成同长度的另一个值，并把 mtime/size 复原
python3 - "$CFG" <<'PY'
import sys,pathlib
p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text().replace('AAAAAAAAAAAAAAAA','BBBBBBBBBBBBBBBB'))
PY
touch -d "@$MT" "$CFG"; echo "size same? $(test "$SZ" = "$(stat -c %s "$CFG")" && echo yes || echo no)"
```

- 再跑一次工具调用，期望**不报旧缓存错误**、并按新凭证重新解析（若新 token 无效则报 `AUTH` 而不是沿用旧缓存成功）。
- 记录：两段 `/onedev-doctor --json` 的 `sessionGeneration`（TUI 里跑）。

### S8 秘密不入日志 / 不入线缆
- 用 S7 的假 token 配置跑一次失败调用，检查：
```bash
grep -rc 'AAAAAAAAAAAAAAAA\|BBBBBBBBBBBBBBBB' "$OUT" "$RUN_DIR/pi-onedev" 2>/dev/null | grep -v ':0$' || echo "0 命中（期望）"
```

- 期望：**0 命中**（包括 `daemon.state.json`、任何日志）。

## 3. 收尾（必做）

```bash
# 只杀本次实验起的 daemon
for p in $(pgrep -f 'dist/daemon/main.js'); do
  case "$(tr '\0' ' ' < /proc/$p/cmdline)" in */mnt/tmp/live-test/*) kill -TERM $p;; esac
done
pgrep -af 'dist/daemon/main.js' | head -3   # 记录残留（应为 0 或仅你日常会话的）
```

**不要**删 `/run/user/$(id -u)/pi-onedev`。

## 4. 报告模板（`$OUT/report.md`）

```markdown
# pi-onedev 真机验收 — <TS>

- dist: `sha256 <...>`（`npm run build` 于 <time>）
- node: <v> ｜ pi: <ver> ｜ kernel: <...>
- 判定口径：每个场景 PASS 需**exit=0 且观测符合期望**；任何超时（124）一律 FAIL。

| # | 场景 | 期望 | 实测（原文摘要） | 结论 |
|---|---|---|---|---|
| S1 | 零-op 不启动 daemon | ≤10s，运行时目录空 |  |  |
| S2 | 单次工具调用后进程退出（#180） | exit=0，≤30s |  |  |
| S3 | 跨会话复用 | instanceId 两次相同 |  |  |
| S4 | 权限 700/600 + lock 字段 | 符合 |  |  |
| S5 | daemon kill -9 后自愈 | 新 instanceId，答案正常 |  |  |
| S6 | /onedev-doctor 文本/JSON/--help/未知参数/不续租 | 同源、报错响亮、uptime 单调 |  |  |
| S7 | 配置换代（同 mtime/size） | generation 变化 |  |  |
| S8 | 秘密 0 命中 | 0 |  |  |

## 结论
- PASS: <n>/8
- 若有 FAIL：贴原始日志路径 + 首行错误
```
