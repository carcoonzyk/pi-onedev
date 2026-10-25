#!/usr/bin/env node
/**
 * 守卫清点前置（pi-onedev#46 F4）：防「守卫被连根拔」。
 *
 * ---------------------------------------------------------------------------
 * 病史（#45 r2 实测）
 * ---------------------------------------------------------------------------
 * 把 `test/guards/tool-surface-golden.guard.test.ts` + `test/support/tool-surface-snapshot.ts`
 * + `test/support/tool-surface-golden.json` 一起删掉，再叠加 label/schema 变异 ⇒ **gate=0**。
 * 根因不是判据弱，而是**没有人在看"守卫还在不在场"**：守卫被删掉以后，它的断言自然消失，
 * 门禁全绿。这与 rust 侧 `tests/export_guard.rs` 的思路同源 —— 先证明"守卫在场且非空壳"，
 * 再谈它的断言。
 *
 * 接线：`scripts/gate.sh` 在**跑腿之前**调用本脚本（改红线之前的最后一道自护），
 * `test/gate-legs.guard.test.ts` 正向断言 gate 输出里出现 `GUARD INVENTORY: GREEN`
 * （把前置从 gate 里删掉 ⇒ 那条守卫判红）。
 *
 * ---------------------------------------------------------------------------
 * 判据（三条，全是文件级真实事实，不做 `toContain("it(")` 式文本命中）
 * ---------------------------------------------------------------------------
 * 域 A（自动扩充，**无人工登记、无位置哨兵**）：所有 `*.guard.test.ts` /
 * `*-guard.test.ts` 测试文件。列表来源优先 `git ls-files -- test`（于是"从工作区删掉
 * 但仍被 git 跟踪"会以「缺失」被判红），git 不可用（非仓库 / 无 git 二进制）时退化为
 * 文件系统扫描，此时"删除"不可见，故再叠一条**数量地板** `MIN_GUARD_FILES`。
 * 域 B（显式登记的承载文件）：判据本身住在守卫之外的那几个文件 —— F1/F2 的
 * `test/gate-legs.guard.test.ts` 已落在域 A；F3 的采集器与 golden 快照在此登记。
 *
 *   1. **存在且非空**：删掉守卫、或把它掏成空文件 ⇒ 红，并点名该文件。
 *   2. **语法树里真有断言**：交给 TypeScript 解析，要求 ≥1 个 `describe(...)` 且**其内**
 *      ≥1 个 `it(...)`/`test(...)`。`export {}` 这种空壳会被判红 —— 判据是 AST 结构，
 *      不是文本里恰好出现 "it(" 两个字。
 *   3. **地板**：域 A 的规模必须 ≥ `MIN_GUARD_FILES`（只允许增长）。兜住"把守卫删掉
 *      同时把上面的承载清单也改瘦"这类连根拔动作在退化域（fs 扫描）下的漏网。
 *
 * 退出码：0 绿 / 1 红（点名文件）/ 3 用法错或域为空（防空集恒真）。
 *
 * ## 为什么拆成「可 import 的纯函数 + CLI 壳」
 * 本文件既被 `scripts/gate.sh` 当可执行脚本跑（真退出码），又被
 * `test/guards/guard-inventory.guard.test.ts` import 进来直接读结构化事实（域来源、数量、
 * 地板）。后者不只是省一次 spawn：本仓 `knip` 只把 `package.json` scripts 与
 * `test/**\/*.test.ts` 当 entry，一个只被 `gate.sh` 调用的 `.mjs` 会被判 "Unused files"。
 * 被测试 import 之后它才是可达模块（CLI 行为由 `import.meta` 主模块判断保留）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ts = createRequire(import.meta.url)("typescript");

/** 本脚本自身位置 → 默认扫描根（仓库根）。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 守卫文件名口径：`x.guard.test.ts`（本仓主流）与 `toolkit-guard.test.ts`（连字符式）。 */
const GUARD_FILE_RE = /[.-]guard\.test\.ts$/;

/**
 * 地板（只允许增长）。2026-10-03 实测域 A = 24（#46 新增 guard-inventory 后）；
 * 新增守卫只会抬高实际值，**删守卫必须显式下调这个数**（下调本身就是可见的 diff）。
 */
export const MIN_GUARD_FILES = 24;

/** 域 B：被判据依赖、但文件名不是 `*.guard.test.ts` 的承载文件（采集器 + golden）。 */
export const DEFAULT_CARRIERS = [
	"test/support/tool-surface-snapshot.ts",
	"test/support/tool-surface-golden.json",
];

/** 用法错：抛出来由 CLI 壳翻成 exit 3（import 方拿到的是异常，不会静默 exit）。 */
class GuardInventoryUsageError extends Error {}

function parseArgs(argv) {
	const opts = { root: REPO_ROOT, min: MIN_GUARD_FILES, carriers: [...DEFAULT_CARRIERS] };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a !== "--root" && a !== "--min" && a !== "--carriers") {
			throw new GuardInventoryUsageError(`未知参数 ${a}`);
		}
		const v = argv[i + 1];
		if (v === undefined) throw new GuardInventoryUsageError(`${a} 缺少取值`);
		if (a === "--root") opts.root = path.resolve(v);
		else if (a === "--min") {
			const n = Number(v);
			if (!Number.isInteger(n) || n < 0) {
				throw new GuardInventoryUsageError(`--min 必须是非负整数（收到 ${v}）`);
			}
			opts.min = n;
		} else opts.carriers = v.length === 0 ? [] : v.split(",").map((s) => s.trim());
		i += 1;
	}
	return opts;
}

/** 域 A：优先 git 跟踪表（能发现"删除"），退化到文件系统扫描。 */
function listGuardFiles(root) {
	const git = spawnSync("git", ["ls-files", "--", "test"], { cwd: root, encoding: "utf8" });
	if (!git.error && git.status === 0) {
		const files = git.stdout
			.split("\n")
			.filter((l) => l.length > 0 && GUARD_FILE_RE.test(l))
			.sort();
		return { origin: "git", files };
	}
	const files = [];
	const walk = (dir) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && GUARD_FILE_RE.test(entry.name)) {
				files.push(path.relative(root, full).split(path.sep).join("/"));
			}
		}
	};
	walk(path.join(root, "test"));
	return { origin: "fs", files: files.sort() };
}

/**
 * 调用表达式的根标识符。入参是 `CallExpression.expression`（不是调用节点本身）。
 * 同时穿透属性访问与**柯里化调用**：`describe.runIf(cond)(..)`、`it.each([..])(..)`
 * 的主调用节点自己的 expression 就是一个 CallExpression，必须一路拆到标识符。
 */
function calleeRoot(node) {
	let cur = node;
	for (;;) {
		if (ts.isPropertyAccessExpression(cur)) {
			cur = cur.expression;
			continue;
		}
		if (ts.isCallExpression(cur)) {
			cur = cur.expression;
			continue;
		}
		break;
	}
	return ts.isIdentifier(cur) ? cur.text : null;
}

/** AST 结构判据：describes ≥ 1 且 **describe 之内**的 it/test ≥ 1。 */
function scanAssertions(rel, text) {
	const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const counts = { describes: 0, tests: 0, testsInsideDescribe: 0 };
	const visit = (node, inDescribe) => {
		let here = inDescribe;
		if (ts.isCallExpression(node)) {
			const root = calleeRoot(node.expression);
			if (root === "describe") {
				counts.describes += 1;
				here = true;
			}
			if (root === "it" || root === "test") {
				counts.tests += 1;
				if (inDescribe) counts.testsInsideDescribe += 1;
			}
		}
		ts.forEachChild(node, (child) => visit(child, here));
	};
	visit(sf, false);
	return counts;
}

/**
 * 纯判据：返回 `{ code, problems, summary }`，不打印、不退出。
 * `code`：0 绿 / 1 红 / 3 域为空（防空集恒真）。
 */
export function checkGuardInventory(opts) {
	const { root, min, carriers } = opts;
	const guards = listGuardFiles(root);
	if (guards.files.length === 0) {
		return {
			code: 3,
			problems: [`扫描域（${root} 的 test/）里一个守卫都没有：扫不到 ≠ 合规（防空集恒真）`],
			origin: guards.origin,
			guards: guards.files,
			carriers,
			min,
		};
	}

	const problems = [];
	if (guards.files.length < min) {
		problems.push(
			`守卫数量 ${guards.files.length} < 地板 ${min}（域=${guards.origin}）：有守卫被删除`
		);
	}
	for (const rel of [...guards.files, ...carriers]) {
		const abs = path.join(root, rel);
		if (!existsSync(abs)) {
			problems.push(`${rel}: 缺失（守卫 / 承载文件被删除）`);
			continue;
		}
		const text = readFileSync(abs, "utf8");
		if (text.trim().length === 0) {
			problems.push(`${rel}: 空文件（守卫被掏空）`);
			continue;
		}
		// 只有域 A（守卫文件）才要求「真断言」；域 B 是采集器/golden，存在且非空即达标。
		if (!guards.files.includes(rel) || !/\.ts$/.test(rel)) continue;
		const counts = scanAssertions(rel, text);
		if (counts.describes === 0) problems.push(`${rel}: 语法树里没有 describe 块（空壳守卫）`);
		else if (counts.testsInsideDescribe === 0)
			problems.push(`${rel}: describe 里没有一条 it/test（空壳守卫）`);
	}
	return {
		code: problems.length > 0 ? 1 : 0,
		problems,
		origin: guards.origin,
		guards: guards.files,
		carriers,
		min,
	};
}

/** CLI 壳：打印判据结果并返回退出码（0 绿 / 1 红 / 3 用法错或域为空）。 */
function main(argv) {
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (e) {
		console.error(`GUARD INVENTORY: 用法错误 —— ${(e instanceof Error && e.message) || e}`);
		return 3;
	}
	const res = checkGuardInventory(opts);
	if (res.code === 3) {
		for (const p of res.problems) console.error(`GUARD INVENTORY: NO GUARDS —— ${p}`);
		return 3;
	}
	if (res.code === 1) {
		for (const p of res.problems) console.error(`  ✗ ${p}`);
		console.error(`GUARD INVENTORY: HAS RED（${res.problems.length} 处）`);
		return 1;
	}
	console.log(
		`GUARD INVENTORY: GREEN (${res.guards.length} 守卫 / ${res.carriers.length} 承载，` +
			`域=${res.origin}，地板=${res.min})`
	);
	return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exit(main(process.argv.slice(2)));
}
