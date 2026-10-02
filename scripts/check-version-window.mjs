#!/usr/bin/env node
/**
 * 版本窗守卫的**进程级**入口（pi-onedev#43）。
 *
 * 为什么需要它：地图 infra#21 红线要求守卫证据是**缺陷态的退出码（exit≠0）**，
 * 而不是口述。而 vitest 的断言失败落在框架内部，反向取证得靠它自己的 runner。
 * 本脚本给出可供门禁/CI/变异实验直接消费的非零退出码。
 *
 * 🔴 反向断言纪律：本脚本的判据是**结构化字段**（解析后的 package.json 对象 +
 * 判定函数的 `pass`），**不是**对文件文本做 `toContain`/grep 命中。删掉注释与文档
 * 后它仍红；把 `dependencies` 塞进宿主任定模块它必红。
 *
 * 用法：
 *   node scripts/check-version-window.mjs                    # 检当前仓 package.json
 *   node scripts/check-version-window.mjs <pkg.json 路径>     # 检任意夹具（变异实验）
 *
 * 退出码：全部断言通过 → 0；任一判红 → 1；用法/读取错误 → 2。
 *
 * ⚠️ 本入口直接 import `.ts`（Node 原生类型剥离，**Node ≥ 22.18 / 23.6+ 默认开启**）。
 *    该要求属于**开发期门禁工具链**，不属于本扩展的运行时加载契约，因此
 *    **不写进 `engines.node`**——那等于拿开发工具链的门槛去抬生产加载门槛。
 *    它的落点是 `scripts/gate.sh` 的 fail-closed 前置自检（Node 不够则 exit 2 并给处置）。
 */
import { readFileSync } from "node:fs";
import { argv, exit } from "node:process";
import { fileURLToPath } from "node:url";

import { versionWindowChecks } from "../test/support/version-window.ts";

const DEFAULT_PKG = fileURLToPath(new URL("../package.json", import.meta.url));
const target = argv[2] ?? DEFAULT_PKG;

let pkg;
try {
	pkg = JSON.parse(readFileSync(target, "utf8"));
} catch (err) {
	console.error(`✗ 无法读取/解析 ${target}：${err instanceof Error ? err.message : String(err)}`);
	exit(2);
}

const verdicts = versionWindowChecks(pkg);
console.log(`版本窗守卫 · ${target}`);
for (const v of verdicts) {
	console.log(`  ${v.pass ? "✓" : "✗"} ${v.id}: ${v.detail}`);
}

const failed = verdicts.filter((v) => !v.pass);
if (failed.length > 0) {
	console.error(`\nVERSION WINDOW: HAS RED (${failed.length} 项判红)`);
	exit(1);
}
console.log("\nVERSION WINDOW: ALL GREEN");
exit(0);
