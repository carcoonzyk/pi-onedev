#!/usr/bin/env bash
# 门禁默认入口（pi-onedev#43）。
#
# 存在理由：本仓的"门禁"不等于 `npm run gate` 这一行字符串——只有**被真正执行的**
# 腿才算门禁。上一轮（pi-tokenrhythm#12）已实测过"腿被定义了却没有任何入口调用
# 它"的形态：那条腿一次都不会跑，而它恰是本仓唯一有鉴别力的面。本脚本把
# "腿的定义"与"腿的执行"收进同一处，杜绝"定义了但不接线"。
#
# ---------------------------------------------------------------------------
# 输出契约（地图 infra#21 硬要求：默认入口全量日志 + 逐段独有摘要行）
# ---------------------------------------------------------------------------
# 每条腿打印 `── [n/N] <腿名> ──` 横幅，末尾打印一张逐腿退出码汇总表，
# 再打印**唯一一句聚合判词** `GATE: ALL GREEN` 或 `GATE: HAS RED`。
# 汇总行 + 聚合判词 + 每条腿脚本自己的摘要行（Tests N passed / VERSION WINDOW: … /
# MATRIX: … / TOOL SURFACE: GREEN / SIZE: GREEN / SURFACE: GREEN）共同构成可核对的完整日志。
#
# 失败语义：沿用 `&&` 链的**首错即停**——某腿红则其后各腿记 `skipped`，
# 不再执行（避免在已知破损的基础上刷噪声）。但汇总表照常打印，便于定位。
#
# 退出码：全绿 → 0；有腿判红 → 1；前置自检失败（Node 太旧等）→ 2。
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT" || exit 2

# 逐腿定义：名称 | 命令
#
# 🔴 #45 新增 `check:file-size`：src 模块尺寸门禁（>500 硬线 / >800 熔断线）。
#    排在 `test` **之前**是刻意的：尺寸违规属于廉价静态违规，应当由本腿**首报**，
#    而不是先让 test 腿里的尺寸守卫代报（那样归因会指向 test，掩盖本腿存在）。
#    新增腿的三条纪律：① 进 LEGS；② 进 package.json scripts；③ 进
#    `test/gate-legs.guard.test.ts` 的 REQUIRED_LEGS —— 少任何一条都会被那条守卫判红。
#
# 🔴 pi-onedev#212 新增 `lint:surface`：工具面尺子（三谓词 + 举证键集，判据见
#    `scripts/lint-surface.mjs`）。它同样是**廉价静态判据**，故排在 `test` 之前、
#    `check:file-size` 之后（尺寸首报的归因仍属尺寸腿）。摘要行 = `SURFACE: GREEN`。
#    它**不是**生成器：`npm run lint:surface` 只读，检查表的重锚入口是
#    `npm run gen:evidence` —— 那条**永不**进 LEGS（门禁自动改基线比手工改更危险）。
LEGS=(
	"build|npm run build"
	"check|npm run check"
	"check:file-size|npm run check:file-size"
	"lint:surface|npm run lint:surface"
	"test|npm run test"
	"check:deep|npm run check:deep"
	"check:version-window|npm run check:version-window"
	"check:version-matrix|npm run check:version-matrix"
)
TOTAL="${#LEGS[@]}"

declare -a LEG_NAME LEG_CODE

# ---------------------------------------------------------------------------
# 🔴 前置自检：开发期工具链的 Node 下限（**不写进 engines.node**）
# ---------------------------------------------------------------------------
# `scripts/check-version-window.mjs` 直接 import `.ts`，依赖 Node 原生类型剥离，
# 该能力自 **Node 22.18 / 23.6** 起默认开启（两个独立起点，不是单一阈值）。
#
# 判定逻辑抽在 `scripts/lib/node-preflight.sh`：23.0–23.5 必须判红，而本机
# Node 24 永远走不到那条分支——不抽出来就只能交付一个**未验证**的分支。
# 守卫测试 `test/node-preflight.guard.test.ts` 用注入版本号逐条驱动它。
#
# 🔴 为什么不写进 `engines.node`：`engines.node` 约束的是**本扩展被宿主加载时的
# 运行时**，而这条脚本是**开发期门禁**（`files` 只发 dist/README/CHANGELOG/LICENSE，
# 脚本根本不发出去）。拿开发工具链的门槛去抬高生产加载门槛，是方向错误。
# 故这里 fail-closed 自检 + 可执行报错信息，`engines.node` 保持 `>=22` 不变。
PREFLIGHT_LIB="$REPO_ROOT/scripts/lib/node-preflight.sh"
if [ ! -f "$PREFLIGHT_LIB" ]; then
	echo "PREFLIGHT: HAS RED —— 缺少 $PREFLIGHT_LIB" >&2
	exit 2
fi
# shellcheck source=scripts/lib/node-preflight.sh
. "$PREFLIGHT_LIB"

echo "════════ pi-onedev 门禁 · $REPO_ROOT ════════"
NODE_VER="$(node -p 'process.versions.node' 2>/dev/null || echo '<缺失>')"
if node_ok; then
	echo "PREFLIGHT: OK (node $NODE_VER ≥ $PI_NODE_FLOOR_HINT，原生 TS 类型剥离可用)"
else
	echo "PREFLIGHT: HAS RED —— node $NODE_VER" >&2
	echo "  需要 Node $PI_NODE_FLOOR_HINT（原生 .ts 类型剥离自这两版起默认开启；23.0–23.5 不在内）。" >&2
	echo "  这是**开发期门禁**的下限，不影响本扩展被宿主加载（engines.node 仍为 >=22）。" >&2
	echo "  处置：升级开发 Node，或换用 Node 22.6+ 并以 --experimental-strip-types 显式启用。" >&2
	echo "PREFLIGHT: HAS RED" >&2
	exit 2
fi
echo

# ---------------------------------------------------------------------------
# 🔴 守卫清点前置（pi-onedev#46 F4）：防「守卫被连根拔」
# ---------------------------------------------------------------------------
# #45 r2 实测：把守卫 + 采集器 + golden 一起删掉，再叠 label/schema 变异 ⇒ **gate=0**。
# 根因不是判据弱，而是"没人看守卫还在不在场"——守卫被删，它的断言自然消失。
# 所以这件事必须由**门禁入口**自己回答，不能指望守卫自查。判据在
# `scripts/check-guard-inventory.mjs`（git 跟踪表 + TypeScript AST 结构 + 数量地板）。
#
# 接线证明：`test/gate-legs.guard.test.ts` 的正向用例断言本轮输出里出现
# `GUARD INVENTORY: GREEN` —— 把这个前置从 gate.sh 里删掉，那条守卫立即判红。
INVENTORY="$REPO_ROOT/scripts/check-guard-inventory.mjs"
if [ ! -f "$INVENTORY" ]; then
	echo "GUARD INVENTORY: HAS RED —— 缺少 $INVENTORY" >&2
	exit 2
fi
if ! node "$INVENTORY"; then
	echo "GUARD INVENTORY: HAS RED —— 守卫清点前置判红（见上方逐条点名）" >&2
	exit 2
fi
echo

stopped=0
for i in "${!LEGS[@]}"; do
	name="${LEGS[$i]%%|*}"
	cmd="${LEGS[$i]#*|}"
	idx=$((i + 1))
	if [ "$stopped" -eq 1 ]; then
		LEG_NAME+=("$name")
		LEG_CODE+=("skipped")
		echo "── [$idx/$TOTAL] $name ──（SKIPPED：前序腿已红，首错即停）"
		continue
	fi
	echo "── [$idx/$TOTAL] $name ──"
	# 单腿失败不触发 set -e（此处未启用），显式取退出码。
	# 🔴 不用管道取码：`cmd | tee …; echo $?` 读到的是 tee 的码，会把缺陷态报成绿。
	eval "$cmd"
	code=$?
	echo "── [$idx/$TOTAL] $name → exit $code ──"
	LEG_NAME+=("$name")
	LEG_CODE+=("$code")
	echo
	if [ "$code" -ne 0 ]; then
		stopped=1
	fi
done

echo "════════════ 门禁汇总 ════════════"
for i in "${!LEG_NAME[@]}"; do
	printf '  %-24s %s\n' "${LEG_NAME[$i]}" "${LEG_CODE[$i]}"
done
echo

fail=0
for c in "${LEG_CODE[@]}"; do
	if [ "$c" != "0" ] && [ "$c" != "skipped" ]; then
		fail=1
	fi
done

if [ "$fail" -eq 0 ]; then
	echo "GATE: ALL GREEN ($TOTAL/$TOTAL 腿通过)"
	exit 0
fi
echo "GATE: HAS RED" >&2
exit 1