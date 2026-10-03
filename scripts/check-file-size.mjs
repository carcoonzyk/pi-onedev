#!/usr/bin/env node
/**
 * 模块尺寸门禁（pi-onedev#45；reviewer F4）。
 *
 * ---------------------------------------------------------------------------
 * 存在理由
 * ---------------------------------------------------------------------------
 * #45 的立项理由就是「`src/index.ts`(929) / `src/issues.ts`(877) 越 800 硬红线」。本票把
 * 两个文件拆到 ≤300，**但拆完若不装门禁，同类复发 100% 可静默合入**：把任一 src 文件
 * 灌到 837 行（reviewer 变异 M7b）时，整套 `gate.sh` 依然全绿。本脚本是那根红线。
 *
 * ## 阈值（三档，取自 APPEND_SYSTEM 的三级尺寸纪律）
 *   - `> 300` **warn**（健康基准线）：新拆分后的 src 全部 ≤287 ⇒ 该档当前零告警，
 *     留给未来增长的**目标档**；只打印提示，不影响退出码。
 *   - `> 500` **red**（警戒缓冲线上界）：硬线。允许缓冲，禁止巨石。
 *   - `> 800` **absolute red**（熔断线）：无条件拆分。单独一档是为了让熔断态在日志里
 *     自带判词（`SIZE: ABSOLUTE RED`），而不是混在普通 red 里。
 *
 * ## 扫描面
 *   仅 `src/` 目录树下的 `.ts`（本票红线是 src 尺寸）。`test/` 不设红线：守卫夹具天然较长，
 *   拿产品代码的阈值去卡测试会逼出"把守卫拆碎"的反向激励。
 *
 * ## 退出码
 *   0 = GREEN（可能有 warn 提示）｜1 = HAS RED（>500）｜2 = ABSOLUTE RED（>800）
 *   3 = 用法错 / 扫描面 0 个 `.ts`（**防空集恒真**：扫不到文件不等于"全仓都合规"）
 *
 * 用法：node scripts/check-file-size.mjs [--root <dir>] [--warn N] [--red N] [--absolute N]
 *      （`--root` 供守卫测试注入合成夹具；默认 `<repo>/src`）
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_WARN = 300;
const DEFAULT_RED = 500;
const DEFAULT_ABSOLUTE = 800;

/** 取下一个参数值：缺失一律 exit 3（不把 `undefined` 静默当成值）。 */
function requireValue(argv, idx, flag) {
	const v = argv[idx];
	if (v === undefined) {
		console.error(`SIZE: USAGE —— ${flag} 缺少取值`);
		process.exit(3);
	}
	return v;
}

function parseArgs(argv) {
	const opts = {
		root: path.join(REPO_ROOT, "src"),
		warn: DEFAULT_WARN,
		red: DEFAULT_RED,
		absolute: DEFAULT_ABSOLUTE,
	};
	let i = 0;
	while (i < argv.length) {
		const arg = argv[i];
		i += 1;
		if (arg === "--root") {
			opts.root = path.resolve(requireValue(argv, i, "--root"));
			i += 1;
		} else if (arg === "--warn") {
			opts.warn = Number(requireValue(argv, i, "--warn"));
			i += 1;
		} else if (arg === "--red") {
			opts.red = Number(requireValue(argv, i, "--red"));
			i += 1;
		} else if (arg === "--absolute") {
			opts.absolute = Number(requireValue(argv, i, "--absolute"));
			i += 1;
		} else {
			console.error(`SIZE: USAGE —— 未知参数 ${arg}`);
			process.exit(3);
		}
	}
	for (const key of ["warn", "red", "absolute"]) {
		if (!Number.isInteger(opts[key]) || opts[key] <= 0) {
			console.error(`SIZE: USAGE —— --${key} 需要正整数（实际 ${opts[key]}）`);
			process.exit(3);
		}
	}
	if (!(opts.warn < opts.red && opts.red < opts.absolute)) {
		console.error(
			`SIZE: USAGE —— 阈值必须严格递增：warn<red<absolute（实际 ${opts.warn}/${opts.red}/${opts.absolute}）`
		);
		process.exit(3);
	}
	return opts;
}

/** 递归收集 `*.ts`（跳过 node_modules / 隐藏目录）。 */
function collectTsFiles(dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectTsFiles(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

/** 行数 = `wc -l` 语义（末尾换行不额外计一行；空文件 0 行）。 */
function countLines(file) {
	const text = readFileSync(file, "utf8");
	if (text.length === 0) return 0;
	const lines = text.split("\n").length;
	return text.endsWith("\n") ? lines - 1 : lines;
}

const opts = parseArgs(process.argv.slice(2));
if (!statSync(opts.root).isDirectory()) {
	console.error(`SIZE: USAGE —— --root 不是目录：${opts.root}`);
	process.exit(3);
}
const files = collectTsFiles(opts.root);
if (files.length === 0) {
	// 防空集恒真：扫不到任何 `.ts` 时必须判红，而不是"没有超线文件 ⇒ 合规"。
	console.error(`SIZE: NO SOURCES —— ${opts.root} 下 0 个 .ts 文件（防空集恒真：无法判合规）`);
	process.exit(3);
}

const rows = files.map((f) => ({ rel: path.relative(opts.root, f), lines: countLines(f) }));
rows.sort((a, b) => b.lines - a.lines || a.rel.localeCompare(b.rel));

const absolute = rows.filter((r) => r.lines > opts.absolute);
const red = rows.filter((r) => r.lines > opts.red && r.lines <= opts.absolute);
const warn = rows.filter((r) => r.lines > opts.warn && r.lines <= opts.red);
const top = rows[0];

const label = `SIZE: 阈值 warn>${opts.warn} red>${opts.red} absolute>${opts.absolute}`;
for (const r of warn)
	console.warn(`⚠ warn      ${r.rel} ${r.lines} 行 > ${opts.warn}（健康基准线，目标档）`);
for (const r of red)
	console.warn(`🔴 red      ${r.rel} ${r.lines} 行 > ${opts.red}（硬线：必须拆分）`);
for (const r of absolute)
	console.warn(`🔴 absolute ${r.rel} ${r.lines} 行 > ${opts.absolute}（熔断线：无条件拆分）`);

const stat = `${files.length} 个 .ts，最大 ${top.rel} ${top.lines} 行`;
if (absolute.length > 0) {
	console.error(`${label}｜${absolute.length} 个文件越熔断线｜${stat}`);
	console.error("SIZE: ABSOLUTE RED");
	process.exit(2);
}
if (red.length > 0) {
	console.error(`${label}｜${red.length} 个文件越硬线｜${stat}`);
	console.error("SIZE: HAS RED");
	process.exit(1);
}
console.log(`${label}｜${warn.length} 个文件在警戒带｜${stat}`);
console.log("SIZE: GREEN");
process.exit(0);
