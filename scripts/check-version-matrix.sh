#!/usr/bin/env bash
# 双版本类型矩阵 + 工具注册面门禁（pi-onedev#43，配方源自 infra#22 / pi-ts-toolkit#25）。
#
# 默认矩阵版本对：`0.99.2 1.0.0`（前者=当前宿主兼容下界，后者=基准）。
#
# ---------------------------------------------------------------------------
# 这个门禁为什么长这样（W0 实测的三类"静默假绿"陷阱）
# ---------------------------------------------------------------------------
# 1. **扩展面单层 = 装饰品**。0.99.2 与 1.0.0 的
#    `dist/core/extensions/types.d.ts` md5 完全相同（`a8b486dca94ea69927fda10a7849d7bc`，
#    本票已在两个隔离沙箱里对实装两版独立复核），只跑扩展面则两遍必然恒等、
#    零鉴别力。故探针分四层：
#      - 层① `probe-extension-api.ts`：扩展 API 面 —— **必须全绿**（真兼容门）；
#      - 层② `probe-agent-core.ts`：`pi-agent-core` 子路径面 —— 1.0 已移除该子路径，
#        **预期层①绿、层②红**；这是矩阵的鉴别力来源；
#      - 层③ 本仓真实 `src/`：交付源码本身在两版都能编过（直接覆盖交付物，非夹具）；
#      - 层④ `check-tool-surface.mjs`：真的 import 编译产物、真的调 `register`，
#        核对 11 个 `onedev_*` 工具名/label/execute —— **本插件的产品级检查**。
#    层②结果跨版本相同 ⇒ 矩阵失去鉴别力 ⇒ 本脚本判红（`distinct` 汇总行）。
# 2. **`PI_PACKAGE_DIR` 泄漏**。宿主会话会导出该变量，若隔离实例不清它，会静默
#    读到宿主安装。本脚本对所有子进程 `env -u`，并内建**版本自证**：装完立刻按
#    **绝对路径**读回 node_modules 里真实的 version，与目标不符即 fail。
# 3. **负控必留**。`negctl.ts` 故意引用不存在的成员，**必须恒红**；若某版本它意外
#    通过，说明 tsc 没在真检查探针，该版本的"全绿"不可信 ⇒ 判红。
#
# 🔴 PATH 纪律：沙箱里的 tsc 一律走**显式路径** `$SANDBOX/node_modules/.bin/tsc`，
#    **不用 npx、不用裸 tsc**。理由：`npm run` 会把本仓 `node_modules/.bin` 前置到
#    PATH，而本仓 devDep 是 1.0.0 基准——一旦解析到仓内 tsc，层①②③ 测的就不是
#    沙箱里那个版本了（W0 已在 `pi-inject#46` 上踩过：`npm run` 前置致版本自证量到
#    仓内 `.bin/pi`）。tsc 二进制缺失即 fail-closed 判红，**不得** `[ -n ] &&` 放行。
#
# 隔离与红线：1.0.0 只允许出现在**沙箱 / 临时 prefix**。本脚本为每个版本建独立沙箱
# （mktemp -d）装到沙箱里，绝不写宿主全局 prefix，也绝不覆盖本仓 node_modules。
#
# 用法：
#   bash scripts/check-version-matrix.sh              # 默认 0.99.2 1.0.0
#   bash scripts/check-version-matrix.sh 0.99.2 1.0.0 1.1.0
#
# 🔴 必须传 **>=2 个版本**：矩阵的鉴别力断言（层②结果跨版本必须有差异）在单版本下
#    无从比较，必然误判为"失去鉴别力"而假红。
#
# 退出码：任一断言不通过 → 1（全绿 → 0）；用法错误 → 2。门禁语义：红即停。
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROBE_DIR="$REPO_ROOT/scripts/version-probe"
PKG="@earendil-works/pi-coding-agent"
CORE="@earendil-works/pi-agent-core"
# 0.99.2 与 1.0.0 的 `dependencies.typebox` 都精确钉在 1.3.27；沙箱显式装同版本，
# 让"宿主提供的 typebox"在沙箱里可预期、可自证（src/index.ts:14 是运行时 import）。
TYPEBOX_PIN="1.3.27"

# 🔴 pi-onedev#174：W4 起本仓有了**真实依赖** undici（每代 scoped 连接池）。
#
# 为什么钉死 8.10.2 而不是 ^8：Pi 宿主自带的也是 8.10.2
# （@earendil-works/pi-coding-agent/node_modules/undici，实测同版本）。跟随 semver 漂移会让
# daemon 的 agent/fetch 与宿主那份变成不同小版本——而裁决 A 明令 agent 与 fetch 必须同属
# 一份包实例，跨实例传 dispatcher 是禁止的。钉死 = 双实例也同版本，行为不分歧。
#
# 沙箱必须显式装它：层③ 编译的是**本仓真实 src/**（src/daemon/pool.ts 运行时 import
# 'undici'），沙箱里没有它就会以 TS2307 假红，两个版本各红一次 ⇒ 矩阵失去鉴别力。
UNDICI_PIN="8.10.2"

VERSIONS=("$@")
if [ "${#VERSIONS[@]}" -eq 0 ]; then VERSIONS=(0.99.2 1.0.0); fi

MIN_VERSIONS=2
if [ "${#VERSIONS[@]}" -lt "$MIN_VERSIONS" ]; then
	echo "MATRIX: 用法错误 —— 至少需要 $MIN_VERSIONS 个版本（当前只给了 ${#VERSIONS[@]} 个：${VERSIONS[*]:-无}）"
	echo
	echo "原因：矩阵的鉴别力断言要求「层② pi-agent-core 子路径面结果跨版本必须有差异」。"
	echo "      单版本无从比较，会被误判为「失去鉴别力」而假红。"
	echo
	echo "正确用法："
	echo "  bash scripts/check-version-matrix.sh                # 默认 0.99.2 1.0.0"
	echo "  bash scripts/check-version-matrix.sh 0.99.2 1.0.0    # 显式指定"
	echo
	echo "若你只想验证单个版本能否编译，请用隔离沙箱直接跑 tsc，不要用本矩阵脚本。"
	exit 2
fi

# 🔴 清掉宿主会话泄漏的 PI_* 定位变量（W0 陷阱 2）。
SCRUB=(env -u PI_PACKAGE_DIR -u PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT)

declare -A EXT_RESULT    # 版本 -> 层①扩展面 (green/red)
declare -A CORE_RESULT   # 版本 -> 层②子路径面 (green/red)
declare -A NEGCTL_RESULT # 版本 -> 负控 (red=符合预期, green=异常)
declare -A REAL_RESULT   # 版本 -> 层③真实 src 编译 (green/red)
declare -A TOOL_RESULT   # 版本 -> 层④工具注册面 (green/red)
declare -A CORE_ABNORMAL # 版本 -> 层②异常失败的真实错误码（非 TS2307 即非预期）
SANDBOXES=()

cleanup() {
	local sb
	for sb in "${SANDBOXES[@]:-}"; do
		[ -n "$sb" ] && [ -d "$sb" ] && rm -rf "$sb"
	done
}
trap cleanup EXIT

fail=0
note_red() { echo "  ✗ $1"; }
note_green() { echo "  ✓ $1"; }

printf '双版本类型矩阵 · 仓库 %s\n' "$REPO_ROOT"
printf '矩阵版本: %s\n\n' "${VERSIONS[*]}"

for V in "${VERSIONS[@]}"; do
	echo "=== 版本 $V ==="
	SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/pi-onedev-matrix-${V//./_}-XXXX")"
	SANDBOXES+=("$SANDBOX")

	# 🔴 沙箱必须是 ESM 包：不写 `type: module`，tsc 的 NodeNext 会把 src/ **发成
	#    CommonJS**（`exports.default = ...`），运行期 import 到的 `default` 是个
	#    module 对象而不是函数 —— 层④ 会以"默认导出不是函数"告红，而那与 pi 版本
	#    无关，是沙箱自造的伪故障。显式落一份最小 package.json 消除这个变量。
	printf '{\n\t"name": "pi-onedev-matrix-sandbox",\n\t"private": true,\n\t"type": "module"\n}\n' \
		> "$SANDBOX/package.json"

	# --- 装包到沙箱（绝不写宿主全局 prefix / 本仓 node_modules）---
	# pi-agent-core 顶层安装是层②的**前提**（嵌套依赖时 TS exports 解析不参与）。
	if ! "${SCRUB[@]}" npm install --prefix "$SANDBOX" --no-audit --no-fund --silent \
		"${PKG}@${V}" "${CORE}@${V}" "typebox@${TYPEBOX_PIN}" "undici@${UNDICI_PIN}" typescript "@types/node" >/dev/null 2>&1; then
		note_red "npm install ${PKG}@${V} 到沙箱失败"
		fail=1
		continue
	fi

	# --- 🔴 版本自证门禁（绝对路径读 package.json，绕开 exports 限制）---
	INSTALLED="$("${SCRUB[@]}" node -p "require('${SANDBOX}/node_modules/${PKG}/package.json').version" 2>/dev/null)"
	if [ "$INSTALLED" != "$V" ]; then
		note_red "版本自证失败：期望 $V，实装 '$INSTALLED'（registry/缓存污染或读取失败）"
		fail=1
		continue
	fi
	note_green "版本自证：沙箱 node_modules 实装 $PKG = $V"

	INSTALLED_TB="$("${SCRUB[@]}" node -p "require('${SANDBOX}/node_modules/typebox/package.json').version" 2>/dev/null)"
	if [ "$INSTALLED_TB" != "$TYPEBOX_PIN" ]; then
		note_red "typebox 版本自证失败：期望 $TYPEBOX_PIN，实装 '$INSTALLED_TB'"
		fail=1
		continue
	fi
	note_green "typebox 版本自证：沙箱实装 = $INSTALLED_TB（与 0.99.2 / 1.0.0 宿主内建版本一致）"

	# 🔴 undici 版本自证（pi-onedev#174）：层③ 编译真实 src/ 需要它；装成别的版本就等于
	# 用 A 版本的类型检查 B 版本的运行时调用面（签名漂移会漏检 ⇒ 假绿）。
	INSTALLED_UNDICI="$("${SCRUB[@]}" node -p "require('${SANDBOX}/node_modules/undici/package.json').version" 2>/dev/null)"
	if [ "$INSTALLED_UNDICI" != "$UNDICI_PIN" ]; then
		note_red "undici 版本自证失败：期望 $UNDICI_PIN，实装 '$INSTALLED_UNDICI'（层③ 会以此版本编真实 src/）"
		fail=1
		continue
	fi
	note_green "undici 版本自证：沙箱实装 = $INSTALLED_UNDICI（与本仓 dependencies 精确钉一致）"

	# 🔴 tsc 走显式路径，且缺失即判红（不靠 npx / 裸 tsc，避免 PATH 前置换版本）。
	TSC="$SANDBOX/node_modules/.bin/tsc"
	if [ ! -x "$TSC" ]; then
		note_red "沙箱内 tsc 不可执行：$TSC（fail-closed，不允许 npx/裸 tsc 回退）"
		fail=1
		continue
	fi

	# 把探针与本仓真实 src 拷进沙箱（tsconfig 用相对 include）。
	cp "$PROBE_DIR"/*.ts "$PROBE_DIR"/*.mjs "$PROBE_DIR"/tsconfig.*.json "$SANDBOX/"
	cp -r "$REPO_ROOT/src" "$SANDBOX/src"

	# 落盘原始 tsc 输出，根因标签由**实测错误码**生成，绝不硬编码。
	run_tsc() { ( cd "$SANDBOX" && "${SCRUB[@]}" "$TSC" -p "$1" >"$SANDBOX/tsc-$1.log" 2>&1 ); }

	tsc_codes() {
		grep -oE 'error TS[0-9]+' "$SANDBOX/tsc-$1.log" 2>/dev/null |
			grep -oE 'TS[0-9]+' | sort -u | tr '\n' ',' | sed 's/,$//'
	}

	# --- 层①扩展 API 面：必须绿（真兼容门）---
	if run_tsc tsconfig.extension-api.json; then
		EXT_RESULT[$V]=green
		note_green "层①扩展 API 面：GREEN（ExtensionAPI / registerTool / typebox 全部命中）"
	else
		EXT_RESULT[$V]=red
		note_red "层①扩展 API 面：RED [$(tsc_codes tsconfig.extension-api.json)] —— 该版本有扩展 API 破坏性变更"
	fi

	# --- 层②pi-agent-core 子路径面：0.99.2 绿；1.0 子路径已移除 ⇒ TS2307 红 ---
	if run_tsc tsconfig.agent-core.json; then
		CORE_RESULT[$V]=green
		note_green "层②pi-agent-core 子路径面：GREEN（子路径可解析）"
	else
		CORE_RESULT[$V]=red
		CODES="$(tsc_codes tsconfig.agent-core.json)"
		if [ "$CODES" = "TS2307" ]; then
			note_red "层②pi-agent-core 子路径面：RED [TS2307] —— 子路径在该版本已移除（预期）"
		else
			note_red "层②pi-agent-core 子路径面：RED [${CODES:-无错误码}] —— ⚠ 非预期的失败原因！"
			CORE_ABNORMAL[$V]="$CODES"
			fail=1
		fi
	fi

	# --- 负控 negctl：必须红；若绿说明 tsc 没在真检查 ---
	if run_tsc tsconfig.negctl.json; then
		NEGCTL_RESULT[$V]=green
		note_red "负控 negctl：意外 GREEN（tsc 可能未真正检查探针 ⇒ 矩阵失效）"
		fail=1
	else
		NEGCTL_RESULT[$V]=red
		note_green "负控 negctl：RED [$(tsc_codes tsconfig.negctl.json)]（符合预期，矩阵能检出坏类型）"
	fi

	# --- 层③本仓真实 src/：必须绿（门禁直接覆盖交付源码，非仅夹具）---
	if run_tsc tsconfig.real-src.json; then
		REAL_RESULT[$V]=green
		note_green "层③本仓真实 src/（$(find "$SANDBOX/src" -name '*.ts' | wc -l) 个 .ts）：GREEN"
	else
		REAL_RESULT[$V]=red
		note_red "层③本仓真实 src/：RED [$(tsc_codes tsconfig.real-src.json)] —— 交付源码在该版本编不过"
		fail=1
	fi

	# --- 层④工具注册面：真的 import 产物 + 真的 register，核对 11 个 onedev_* 工具 ---
	if [ -f "$SANDBOX/out/index.js" ]; then
		if "${SCRUB[@]}" node "$SANDBOX/check-tool-surface.mjs" "$SANDBOX/out/index.js" \
			>"$SANDBOX/tool-surface.log" 2>&1; then
			TOOL_RESULT[$V]=green
			note_green "层④工具注册面：GREEN ($(grep -oE '[0-9]+ 个工具' "$SANDBOX/tool-surface.log" | head -1))"
		else
			TOOL_RESULT[$V]=red
			note_red "层④工具注册面：RED — $(tail -2 "$SANDBOX/tool-surface.log" | tr '\n' ' ')"
			fail=1
		fi
	else
		TOOL_RESULT[$V]=red
		note_red "层④工具注册面：RED — 编译产物 out/index.js 不存在（层③未产出）"
		fail=1
	fi
	echo
done

# ---------------------------------------------------------------------------
# 汇总判定
# ---------------------------------------------------------------------------
echo "==================== 矩阵汇总 ===================="
printf '%-9s %-12s %-14s %-10s %-12s %-12s\n' VERSION 层①扩展面 层②子路径 负控 层③真实src 层④工具面
for V in "${VERSIONS[@]}"; do
	printf '%-9s %-12s %-14s %-10s %-12s %-12s\n' \
		"$V" "${EXT_RESULT[$V]:-skip}" "${CORE_RESULT[$V]:-skip}" "${NEGCTL_RESULT[$V]:-skip}" \
		"${REAL_RESULT[$V]:-skip}" "${TOOL_RESULT[$V]:-skip}"
done
echo

# 规则 1：层①扩展 API 面必须全绿（这才是真兼容门）
for V in "${VERSIONS[@]}"; do
	if [ "${EXT_RESULT[$V]:-}" != "green" ]; then
		echo "MATRIX RED: 层①扩展 API 面在 $V 非绿"
		fail=1
	fi
done

# 规则 1b：层③真实 src 必须全绿（交付源码本身在两版都能编过）
for V in "${VERSIONS[@]}"; do
	if [ "${REAL_RESULT[$V]:-}" != "green" ]; then
		echo "MATRIX RED: 层③真实 src/ 在 $V 非绿"
		fail=1
	fi
done

# 规则 1c：层④工具注册面必须全绿（产品级检查：11 个 onedev_* 工具面不能漂）
for V in "${VERSIONS[@]}"; do
	if [ "${TOOL_RESULT[$V]:-}" != "green" ]; then
		echo "MATRIX RED: 层④工具注册面在 $V 非绿"
		fail=1
	fi
done

# 规则 2（🔴 反向断言）：层②结果必须在版本间**有差异**，否则矩阵失去鉴别力。
distinct=no
first_core=""
for V in "${VERSIONS[@]}"; do
	c="${CORE_RESULT[$V]:-}"
	[ -z "$c" ] && continue
	if [ -z "$first_core" ]; then first_core="$c"; elif [ "$c" != "$first_core" ]; then distinct=yes; fi
done
if [ "$distinct" = "yes" ]; then
	echo "MATRIX OK: 层②结果跨版本有差异（矩阵具鉴别力，非装饰品）"
else
	echo "MATRIX RED: 层②结果跨版本无差异 ⇒ 矩阵恒真，失去鉴别力（只跑扩展面即此状）"
	fail=1
fi

# 规则 3：负控必须全红（每版都要能检出坏类型）
for V in "${VERSIONS[@]}"; do
	if [ "${NEGCTL_RESULT[$V]:-}" = "green" ]; then
		echo "MATRIX RED: 负控在 $V 变绿，矩阵无效"
		fail=1
	fi
done

# 规则 4：层②若红，必须是因为 TS2307（子路径被移除）这一**预期**原因；
# 任何其他错误码都是探针自身的错，不可当"子路径已移除"放行过去。
for V in "${VERSIONS[@]}"; do
	if [ -n "${CORE_ABNORMAL[$V]:-}" ]; then
		echo "MATRIX RED: 层②在 $V 的失败原因非预期（错误码 ${CORE_ABNORMAL[$V]}，预期 TS2307）——探针或安装有问题，不可当兼容结论"
		fail=1
	fi
done

echo
if [ "$fail" -eq 0 ]; then echo "MATRIX: ALL GREEN"; else echo "MATRIX: HAS RED"; fi
exit "$fail"