/**
 * 判据工具：typebox 的**运行时** import 必须存在，且每一处都在扩展入口的静态
 * import 图内可达（pi-onedev#45）。
 *
 * ---------------------------------------------------------------------------
 * 为什么判据从「读 src/index.ts 一个文件」升级成「扫整棵 src/ + 可达性」（#45）
 * ---------------------------------------------------------------------------
 * #45 之前：`src/index.ts` 是唯一持有 `import { Type } from "typebox"` 的文件，
 * 于是 e2e 测试直接读那一个文件判 `from "typebox"` 在场。拆分后 typebox 的运行时
 * import 落在 `src/tool-params.ts` / `src/tools/*.ts`（`src/index.ts` 只是接线面，
 * 留一个用不到的 import 会被 lint 判红），单一文件读面不再成立。
 *
 * 判据只做**读面聚合**（1 个文件 → 整棵 src/），断言强度只增不减：
 *   旧：src/index.ts 文本里出现 `from "typebox"`。
 *       —— 该判据对 `import type`（编译期擦除、运行时不依赖 typebox）**同样判绿**；
 *       —— 且只要入口文本里留着什么 typebox 字样就算过，管不到真实 import 是否还在
 *          可执行路径上（孤儿 import 照绿）。
 *   新：(a) 整棵 src/ 树内**运行时** import typebox 的文件集非空（排除 `import type`，
 *          比旧的宽匹配更严）；(b) 该集合每一项都能从 `src/index.ts` 经静态相对
 *          import 图**传递可达**（孤儿即红）。(b) 是旧判据完全没有的能力。
 *
 * 🔴 防空集恒真：`importers` 为空时 `typeboxRuntimeOk()` 返回 false（而不是
 *    「没有孤儿所以通过」）——否则"把 typebox 全删了"会静默判绿。
 */

/** 相对 `src/` 根的 posix 风格路径集合（键）= 各源文件的完整文本（值）。 */
export type SourceFiles = Record<string, string>;

export interface TypeboxRuntimeReport {
	/** 运行时 import typebox 的文件（相对 src/ 根）。 */
	importers: string[];
	/** 运行时 import typebox、但从入口不可达的孤儿文件。 */
	orphans: string[];
	/** 自入口起静态可达的文件集合（含入口自身）。 */
	reachable: string[];
}

/** 运行时（值）import 语句；`import type ... from "typebox"` 被显式排除。 */
const RUNTIME_TYPEBOX_RE = /^[ \t]*import\s+(?!type\b)[^;]*?from\s+"typebox"/m;
/** 相对模块说明符：`from "./x.js"` / `from "../y.js"` / `export … from "./z.js"`。 */
const RELATIVE_FROM_RE = /from\s+"(\.[^"]*)"/g;

/** `./a.js` / `../b.js` → 相对 src/ 根的 `.ts` 源文件路径；非相对说明符返回 null。 */
function resolveSpecifier(fromFile: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	const dir = fromFile.split("/").slice(0, -1);
	for (const seg of specifier.split("/")) {
		if (seg === "." || seg === "") continue;
		if (seg === "..") {
			if (dir.length === 0) return null;
			dir.pop();
			continue;
		}
		dir.push(seg);
	}
	const joined = dir.join("/");
	const base = joined.endsWith(".js") ? joined.slice(0, -3) : joined;
	return `${base}.ts`;
}

/** 从 `entry` 出发，沿静态相对 import/export 图做可达性遍历。 */
function reachableFrom(files: SourceFiles, entry: string): Set<string> {
	const seen = new Set<string>([entry]);
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.shift() as string;
		const text = files[file];
		if (text === undefined) continue;
		for (const m of text.matchAll(RELATIVE_FROM_RE)) {
			const target = resolveSpecifier(file, m[1]);
			if (target && files[target] !== undefined && !seen.has(target)) {
				seen.add(target);
				queue.push(target);
			}
		}
	}
	return seen;
}

export function typeboxRuntimeReport(files: SourceFiles, entry: string): TypeboxRuntimeReport {
	const importers = Object.keys(files)
		.filter((f) => RUNTIME_TYPEBOX_RE.test(files[f]))
		.sort();
	const reachable = reachableFrom(files, entry);
	return {
		importers,
		reachable: [...reachable].sort(),
		orphans: importers.filter((f) => !reachable.has(f)),
	};
}

/** 判据：通过 ⇔ 至少一处运行时 import typebox，且没有孤儿。 */
export function typeboxRuntimeOk(report: TypeboxRuntimeReport): boolean {
	return report.importers.length > 0 && report.orphans.length === 0;
}
