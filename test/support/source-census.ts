/**
 * 结构化源码清点（pi-onedev#175 轮 3；reviewer R2 / P2-1）。
 *
 * ---------------------------------------------------------------------------
 * 为什么不是正则
 * ---------------------------------------------------------------------------
 * R2 实测两个反例，都出自「文本匹配冒充结构化判据」：
 *   - 同一个文件里出现**第二处** `new DirectOneDevClient(` 时，旧 census 用
 *     `.includes()` 按**文件**去重 ⇒ 计数仍是 1，变异体存活（逃逸探测绿）。
 *   - `catch` 正则扫的是**原始文本** ⇒ 注释里出现 "catch" 一词就假红（M-3 实测）。
 *
 * 正解不是"再小心一点地写正则"，而是让判据住到**语法树**上：注释与字符串字面量
 * 天然不是 `NewExpression` / `CatchClause` 节点，于是"注释里写了什么"不可能影响判据，
 * 而"同文件第二处构造"必然被逐节点计数看见。
 *
 * 本模块只做纯函数（输入 `{rel,text}` 列表，输出结构化事实），守卫与负控共用同一份实现，
 * 于是"负控真的走了生产判据"这件事不需要第二个实现来背书。
 */
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");

export interface SourceFileLike {
	rel: string;
	text: string;
}

/** 递归收集目录下的 `.ts` 文件（跳过 node_modules / dist / 测试快照目录）。 */
export function tsFilesUnder(
	root: string,
	opts: { skip?: readonly string[] } = {}
): SourceFileLike[] {
	const skip = new Set(opts.skip ?? ["node_modules", "dist", ".git"]);
	const out: SourceFileLike[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (skip.has(entry.name)) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith(".ts")) {
				out.push({ rel: full, text: readFileSync(full, "utf8") });
			}
		}
	};
	walk(root);
	return out;
}

function parse(file: SourceFileLike): import("typescript").SourceFile {
	return ts.createSourceFile(
		file.rel,
		file.text,
		ts.ScriptTarget.Latest,
		true,
		file.rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
	);
}

export interface NodeHit {
	rel: string;
	line: number;
	snippet: string;
}

function visit(node: import("typescript").Node, fn: (n: import("typescript").Node) => void): void {
	fn(node);
	node.forEachChild((child) => {
		visit(child, fn);
	});
}

function lineOf(sf: import("typescript").SourceFile, node: import("typescript").Node): number {
	return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * `new <className>(` 的**次数**账（每文件）。同一文件出现两处 ⇒ 2。
 * 注释/字符串里写的名字不会被计入（它们不是 NewExpression）。
 */
export function newExpressionCounts(
	files: readonly SourceFileLike[],
	className: string
): Record<string, number> {
	const out: Record<string, number> = {};
	for (const file of files) {
		const sf = parse(file);
		let count = 0;
		visit(sf, (node) => {
			if (ts.isNewExpression(node) && node.expression.getText(sf) === className) count += 1;
		});
		if (count > 0) out[file.rel] = count;
	}
	return out;
}

/**
 * `catch` 块内出现「构造函数或工厂转发」的站点（静默回退的形态）。
 *
 * 两种缩写一起抓，因为 R1 的变异实测证明只抓 `new X(` 会被 `directClient(...)` 转发逃掉。
 */
export function fallbackInCatchSites(
	files: readonly SourceFileLike[],
	opts: { className: string; factoryNames: readonly string[] }
): NodeHit[] {
	const factories = new Set(opts.factoryNames);
	const hits: NodeHit[] = [];
	for (const file of files) {
		const sf = parse(file);
		visit(sf, (node) => {
			if (!ts.isCatchClause(node) || node.block === undefined) return;
			let found = false;
			visit(node.block, (inner) => {
				if (found) return;
				if (ts.isNewExpression(inner) && inner.expression.getText(sf) === opts.className) {
					found = true;
				} else if (
					ts.isCallExpression(inner) &&
					ts.isIdentifier(inner.expression) &&
					factories.has(inner.expression.text)
				) {
					found = true;
				}
			});
			if (found) hits.push({ rel: file.rel, line: lineOf(sf, node), snippet: "catch → direct" });
		});
	}
	return hits;
}

/**
 * 以**标识符**形态出现某个名字的站点（变量/属性名/参数名，注释与字符串不算）。
 *
 * 用途（pi-onedev#218）：判「某个重复实现的入参/循环已经被连根删掉」——只看调用计数
 * 不够（换一个 helper 名就能重建第二条路径），而标识符出现次数为 0 是"能力搬走"的
 * 直接证据。AST 判据同时免疫注释里写的历史说明（本仓头注大量引用旧符号）。
 */
export function identifierMentions(files: readonly SourceFileLike[], name: string): NodeHit[] {
	const hits: NodeHit[] = [];
	for (const file of files) {
		const sf = parse(file);
		visit(sf, (node) => {
			if (!ts.isIdentifier(node) || node.text !== name) return;
			hits.push({ rel: file.rel, line: lineOf(sf, node), snippet: node.getText(sf) });
		});
	}
	return hits;
}

/** 某个 `const <name> = [...]` 字面量数组的元素（matrix 的调用清单等）。 */
export function arrayLiteralElements(
	files: readonly SourceFileLike[],
	varName: string
): Array<{ rel: string; elements: string[] }> {
	const out: Array<{ rel: string; elements: string[] }> = [];
	for (const file of files) {
		const sf = parse(file);
		visit(sf, (node) => {
			if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
			if (node.name.text !== varName) return;
			const init = node.initializer;
			if (init === undefined || !ts.isArrayLiteralExpression(init)) return;
			out.push({ rel: file.rel, elements: init.elements.map((e) => e.getText(sf)) });
		});
	}
	return out;
}

/**
 * `obj.<method>(…)` 的调用站点（AST 的 CallExpression，不是文本正则）。
 *
 * 用途：工具消费者 census —— 「有没有真的调工具」必须由调用节点回答，注释/字符串里
 * 写的 `tool.execute(` 不是调用，不该被点名（reviewer R3 / P2-1）。
 */
export function methodCallSites(files: readonly SourceFileLike[], methodName: string): NodeHit[] {
	const hits: NodeHit[] = [];
	for (const file of files) {
		const sf = parse(file);
		visit(sf, (node) => {
			if (!ts.isCallExpression(node)) return;
			const callee = node.expression;
			if (!ts.isPropertyAccessExpression(callee)) return;
			if (callee.name.text !== methodName) return;
			hits.push({
				rel: file.rel,
				line: lineOf(sf, node),
				snippet: node.getText(sf).slice(0, 120),
			});
		});
	}
	return hits;
}

/**
 * 以**裸标识符**调用的函数名站点（installBusinessEnv(…) / startBusinessClient(…) …）。
 *
 * 🔴 reviewer R4 / P2-1：消费者 census 的旧判据是**模块说明符存在性**（import 了就算装好），
 * 于是"保留 import、删掉调用"可以静默通过（该文件随后会读宿主机配置并拉起真 daemon）。
 * 判据必须落在**调用节点**上：import 说明符不是调用，注释/字符串里的名字也不是调用。
 */
export function identifierCallSites(
	files: readonly SourceFileLike[],
	names: readonly string[]
): NodeHit[] {
	const wanted = new Set(names);
	const hits: NodeHit[] = [];
	for (const file of files) {
		const sf = parse(file);
		visit(sf, (node) => {
			if (!ts.isCallExpression(node)) return;
			const callee = node.expression;
			if (!ts.isIdentifier(callee) || !wanted.has(callee.text)) return;
			hits.push({
				rel: file.rel,
				line: lineOf(sf, node),
				snippet: node.getText(sf).slice(0, 120),
			});
		});
	}
	return hits;
}

/**
 * 以**裸标识符或成员属性**调用的函数名站点（`f(…)` 与 `x.f(…)` 都算）。
 *
 * 为什么需要成员形态：`import * as fx` 之后写 `fx.withUdsClient(…)` 在 `identifierCallSites`
 * 里是**不存在**的（callee 是 PropertyAccessExpression），于是"装了业务环境"这件事会漏判，
 * 那个文件就悄悄退出受管清单（r6 的拼写逃逸换了个位置复发）。一次遍历同时收两种形态，
 * 也顺手把"每种形态各扫一遍全树"的 7 次解析压成 1 次。
 */
export function calleeCallSites(
	files: readonly SourceFileLike[],
	names: readonly string[]
): NodeHit[] {
	const wanted = new Set(names);
	const hits: NodeHit[] = [];
	for (const file of files) {
		const sf = parse(file);
		visit(sf, (node) => {
			if (!ts.isCallExpression(node)) return;
			const callee = node.expression;
			const name = ts.isIdentifier(callee)
				? callee.text
				: ts.isPropertyAccessExpression(callee)
					? callee.name.text
					: undefined;
			if (name === undefined || !wanted.has(name)) return;
			hits.push({ rel: file.rel, line: lineOf(sf, node), snippet: node.getText(sf).slice(0, 120) });
		});
	}
	return hits;
}

/**
 * 源码里**字符串字面量**提及某个标记的站点。
 *
 * 用途：`new URL("../dist/index.js", import.meta.url)` 这类产物入口引用不是模块说明符
 * （`moduleSpecifiers` 看不见），但它确实把 `dist` 图拉进测试进程，因此单独清点。
 */
export function stringLiteralMentions(files: readonly SourceFileLike[], needle: string): NodeHit[] {
	const hits: NodeHit[] = [];
	for (const file of files) {
		const sf = parse(file);
		visit(sf, (node) => {
			if (!ts.isStringLiteralLike(node) || !node.text.includes(needle)) return;
			hits.push({
				rel: file.rel,
				line: lineOf(sf, node),
				snippet: node.getText(sf).slice(0, 120),
			});
		});
	}
	return hits;
}

/** 一条「错误码字面量」事实：位置 + 字面值（用于错误码封闭的 census 判据）。 */
export interface ErrorCodeLiteral {
	rel: string;
	line: number;
	/** 该站点声明/返回的码原文。 */
	value: string;
	/** 形态：OneDevError 的 options.code / 内联错误信封对象的 code。 */
	form: "onedeverror-options" | "inline-envelope";
}

/** 取对象字面量里某个属性名（且值为字符串字面量）的字面值。 */
function stringProp(
	node: import("typescript").ObjectLiteralExpression,
	name: string
): string | undefined {
	for (const prop of node.properties) {
		if (!ts.isPropertyAssignment(prop)) continue;
		const key = prop.name;
		const keyText = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
		if (keyText !== name) continue;
		const init = prop.initializer;
		if (ts.isStringLiteralLike(init)) return init.text;
		return undefined;
	}
	return undefined;
}

/**
 * 工具层**错误码字面量**站点（pi-onedev#216 ③ 的静态 census）。
 *
 * 两种形态，都是"返回/声明一个码"的唯一写法：
 *  ① new OneDevError(msg, status, translated, { code: "<literal>" }) —— 抛错时的病因码；
 *  ② { status: "error", code: "<literal>", … } —— 内联错误信封。
 *
 * 🔴 判据落在 **AST** 上：注释里写的 code 不是 PropertyAssignment，不会假红；
 * 非字面量（变量/取反/拼接）也不被计入 —— 那种站点的码来源另有单一事实源，
 * 由 errorCodeFromStatus 的全域扫掠兜住（见 test/guards/output-contract.guard.test.ts）。
 */
export function errorCodeLiterals(files: readonly SourceFileLike[]): ErrorCodeLiteral[] {
	const hits: ErrorCodeLiteral[] = [];
	for (const file of files) {
		const sf = parse(file);
		visit(sf, (node) => {
			if (ts.isNewExpression(node)) {
				if (node.expression.getText(sf) !== "OneDevError") return;
				const args = node.arguments ?? [];
				const last = args[args.length - 1];
				if (last === undefined || !ts.isObjectLiteralExpression(last)) return;
				const value = stringProp(last, "code");
				if (value !== undefined)
					hits.push({ rel: file.rel, line: lineOf(sf, node), value, form: "onedeverror-options" });
				return;
			}
			if (!ts.isObjectLiteralExpression(node)) return;
			if (stringProp(node, "status") !== "error") return;
			const value = stringProp(node, "code");
			if (value !== undefined)
				hits.push({ rel: file.rel, line: lineOf(sf, node), value, form: "inline-envelope" });
		});
	}
	return hits;
}

/** 门禁/契约里的相对路径（仓库根相对，POSIX 分隔符）。 */
export function repoRel(root: string, file: string): string {
	return path.relative(root, file).split(path.sep).join("/");
}
