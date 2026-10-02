#!/usr/bin/env bash
# 开发期 Node 前置自检（pi-onedev 门禁第 0 腿）。
#
# 抽成独立单元而不是把判定塞在 gate.sh 里，是为了让守卫测试**真正执行**它：
# 23.0–23.5 这条 fail-open 带在本机（Node 24）**永远走不到**，若不抽出来就只能
# 交付一个未验证的分支——而"交付未验证的自动分支"正是本图反复打回的形态。
# 抽出来后，`test/node-preflight.guard.test.ts` 用注入版本号逐条驱动它。
#
# 🔴 为什么有两个起点：Node 原生 `.ts` 类型剥离默认开启的版本是 **22.18 与 23.6**
#   （22.x 与 23.x 两条独立分支）。旧写法 `[ "$major" -gt 22 ] && return 0` 把
#   **任何 major>22 一律判 OK**，于是 Node 23.0–23.5 会打印"类型剥离可用"——
#   与本脚本自己头注里写的双起点直接矛盾。
#
# 🔴 为什么不写进 `engines.node`：`engines.node` 约束的是**本扩展被宿主加载时的
#   运行时**，而本脚本是**开发期门禁**（`files` 只发 dist/README/CHANGELOG/LICENSE，
#   脚本根本不发出去）。拿开发工具链的门槛去抬生产加载门槛是方向错误，故这里
#   fail-closed 自检，`engines.node` 保持 `>=22` 不变。
#
# 用法：
#   source 本文件 → 调用 node_ok [版本号]   （省略版本号则读当前 node）
#   bash 本文件 [--check] [版本号]           （CLI 模式：0 = 可用，1 = 不可用）
set -uo pipefail

# 原生 TS 类型剥离的双起点。
PI_NODE_MIN_22_MAJOR=22
PI_NODE_MIN_22_MINOR=18
PI_NODE_MIN_23_MAJOR=23
PI_NODE_MIN_23_MINOR=6

# 人类可读的门槛描述（只用于报错文案，不参与判定）。
PI_NODE_FLOOR_HINT=">=22.18 或 >=23.6"

node_ok() {
	# 用 `$#` 而不是 `[ -z "$v" ]` 区分「未传参」与「传了空串」：
	# 空串是**垃圾输入**，必须 fail-closed；把它当成「读当前 node」就是新的 fail-open。
	local v="${1-}" major minor
	if [ $# -eq 0 ]; then
		v="$(node -p 'process.versions.node' 2>/dev/null)" || return 1
	fi
	major="${v%%.*}"
	minor="${v#*.}"; minor="${minor%%.*}"
	# 非数字输入一律 fail-closed（不靠 `-n` 短路放行）。
	case "$major$minor" in
	'' | *[!0-9]*) return 1 ;;
	esac
	# 24+：双起点之上，全部具备。
	[ "$major" -gt "$PI_NODE_MIN_23_MAJOR" ] && return 0
	# 23.x：需 ≥ 23.6。**23.0–23.5 属 fail-open 带，必须判红。**
	[ "$major" -eq "$PI_NODE_MIN_23_MAJOR" ] && [ "$minor" -ge "$PI_NODE_MIN_23_MINOR" ] && return 0
	# 22.x：需 ≥ 22.18。
	[ "$major" -eq "$PI_NODE_MIN_22_MAJOR" ] && [ "$minor" -ge "$PI_NODE_MIN_22_MINOR" ] && return 0
	# 其余（20/21/… 与 23.0–23.5）一律 fail-closed。
	return 1
}

# CLI 模式：便于守卫测试与人工排查直接调用。
#   bash 本文件 [--check] [版本号]   → 0 = 可用，1 = 不可用
#   （不传版本号时才去读当前 node；传了空串是**垃圾输入**，按 fail-closed 判红）
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	if [ "${1:-}" = "--check" ]; then shift; fi
	if [ $# -eq 0 ]; then node_ok; else node_ok "$1"; fi
	exit $?
fi