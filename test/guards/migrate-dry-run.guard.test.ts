import { createRequire } from "node:module";
/**
 * 守卫：迁移**读写域**结构判据（pi-onedev#196 dry-run 零写入 + #195 apply 写域 + W-5 闭包）。
 *
 * 三件被判的事实（全部落在语法树上，正则/文本存在性不作为判据）：
 *   1. **只读域零写入**：plan/refs/provenance 一组（194a）不得出现 `post/put/del/request` 调用节点；
 *   2. **写域是白名单**：`src/migrate/**` + `src/comments/move.ts` + `src/tools/migrate.ts` 里的
 *      每一个写调用节点都必须落在登记的写域文件里（新增可写文件必须改数据）；写域非空（防空集恒真）；
 *   3. **W-5 import 闭包**：只读域 import 的每个符号，沿**同文件调用**传递闭包后不得触达写入。
 *      域仍是文件白名单的话，plan-read 引入的共享读模块里新加一个可写 helper 就永远扫不到。
 *
 * 域外同形反证 + 合成负控保证"判据真的在做判断"，而不是恒绿。
 */
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { type SourceFileLike, repoRel, tsFilesUnder } from "../support/source-census.js";

const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
const ROOT = path.resolve(import.meta.dirname, "../..");

/** 只读域（194a 的 dry-run 核心 + #195 引入的纯函数小件）：一个写节点都不许有。 */
const READ_ONLY_FILES = [
	"src/migrate/apply-types.ts",
	"src/migrate/comment-body.ts",
	"src/migrate/plan-comment.ts",
	"src/migrate/plan-issue.ts",
	"src/migrate/plan-read.ts",
	"src/migrate/plan-shared.ts",
	"src/migrate/plan-specs.ts",
	"src/migrate/plan-types.ts",
	"src/migrate/plan.ts",
	"src/migrate/provenance.ts",
	"src/migrate/ref-context.ts",
	"src/migrate/refs.ts",
] as const;

/** 写域（白名单）：迁移可写 helper 只能住在这里，新增文件必须同时改这份数据。 */
const WRITE_FILES = [
	"src/comments/move.ts",
	"src/migrate/apply-create.ts",
	"src/migrate/apply-issue.ts",
	"src/migrate/apply-writes.ts",
	"src/migrate/apply.ts",
	"src/migrate/attachments.ts",
	"src/tools/migrate.ts",
] as const;

/** 禁用写方法：`request` 是通用入口，放行它等于给写开后门。 */
const WRITE_METHODS = ["post", "put", "del", "request"] as const;

interface Loaded extends SourceFileLike {
	sf: import("typescript").SourceFile;
}

function load(rel: string): Loaded {
	const abs = path.join(ROOT, rel);
	const text = ts.sys.readFile(abs);
	if (text === undefined) throw new Error(`守卫：登记的文件不存在 ${rel}`);
	return {
		rel,
		text,
		sf: ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
	};
}

function visit(node: import("typescript").Node, fn: (n: import("typescript").Node) => void): void {
	fn(node);
	node.forEachChild((child) => visit(child, fn));
}

function lineOf(sf: import("typescript").SourceFile, node: import("typescript").Node): number {
	return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** `obj.<method>(…)` 调用节点（AST，不看注释/字符串）。 */
function writeCallSites(
	file: Loaded,
	methods: readonly string[] = WRITE_METHODS
): Array<{ line: number; snippet: string }> {
	const hits: Array<{ line: number; snippet: string }> = [];
	visit(file.sf, (node) => {
		if (!ts.isCallExpression(node)) return;
		const callee = node.expression;
		if (!ts.isPropertyAccessExpression(callee)) return;
		if (!methods.includes(callee.name.text)) return;
		hits.push({ line: lineOf(file.sf, node), snippet: node.getText(file.sf).slice(0, 120) });
	});
	return hits;
}

// ---------------------------------------------------------------------------
// import 闭包（W-5）：解析相对 import → 收集符号 → 沿同文件调用找写入
// ---------------------------------------------------------------------------

interface ImportedNames {
	spec: string;
	names: string[];
}

function importsOf(file: Loaded): ImportedNames[] {
	const out: ImportedNames[] = [];
	visit(file.sf, (node) => {
		if (!ts.isImportDeclaration(node)) return;
		const spec = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
		if (!spec.startsWith(".")) return;
		const names: string[] = [];
		const bindings = node.importClause?.namedBindings;
		if (bindings !== undefined && ts.isNamedImports(bindings)) {
			for (const el of bindings.elements) names.push((el.propertyName ?? el.name).text);
		}
		if (names.length > 0) out.push({ spec, names });
	});
	return out;
}

function resolveRelative(fromRel: string, spec: string): string | null {
	if (!spec.startsWith(".")) return null;
	const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
	return joined.replace(/\.js$/, ".ts");
}

/** 文件内顶层可被 import 的符号名 → 声明节点。 */
function topLevelSymbols(
	file: Loaded
): Map<string, import("typescript").Node | import("typescript").Node[]> {
	const out = new Map<string, import("typescript").Node | import("typescript").Node[]>();
	for (const stmt of file.sf.statements) {
		if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
			out.set(stmt.name.text, stmt);
			continue;
		}
		if (!ts.isVariableStatement(stmt)) continue;
		for (const decl of stmt.declarationList.declarations) {
			if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue;
			out.set(decl.name.text, decl.initializer);
		}
	}
	return out;
}

const MAX_DEPTH = 6;

/**
 * 从某个导出符号出发，沿**同文件**的裸标识符调用递归，收集可达的写调用点。
 * 跨文件调用不再展开（跨文件那一层由"只读域 import 了谁的符号"逐层覆盖）。
 */
function reachableWrites(
	file: Loaded,
	symbol: string,
	symbols: Map<string, import("typescript").Node | import("typescript").Node[]>,
	depth = 0,
	seen = new Set<string>()
): Array<{ file: string; symbol: string; line: number }> {
	const node = symbols.get(symbol);
	if (node === undefined || depth > MAX_DEPTH || seen.has(symbol)) return [];
	seen.add(symbol);
	const hits: Array<{ file: string; symbol: string; line: number }> = [];
	const nodes = Array.isArray(node) ? node : [node];
	for (const root of nodes) {
		visit(root, (inner) => {
			if (!ts.isCallExpression(inner)) return;
			const callee = inner.expression;
			if (ts.isPropertyAccessExpression(callee)) {
				if (!WRITE_METHODS.includes(callee.name.text)) return;
				hits.push({ file: file.rel, symbol, line: lineOf(file.sf, inner) });
				return;
			}
			if (!ts.isIdentifier(callee)) return;
			hits.push(...reachableWrites(file, callee.text, symbols, depth + 1, seen));
		});
	}
	return hits;
}

/** 只读域的相对 import 传递闭包（文件集合；含只读域自身）。 */
function closureOf(readFiles: readonly string[]): string[] {
	const seen = new Set<string>(readFiles);
	const queue = [...readFiles];
	while (queue.length > 0) {
		const rel = queue.pop() as string;
		const file = load(rel);
		for (const imp of importsOf(file)) {
			const target = resolveRelative(rel, imp.spec);
			if (target === null || seen.has(target)) continue;
			seen.add(target);
			queue.push(target);
		}
	}
	return [...seen].sort();
}

/** 只读域的**共享依赖**（排除域内文件）：闭包完整性判据的落点。 */
function sharedDependencies(): string[] {
	return closureOf(READ_ONLY_FILES).filter(
		(rel) => !(READ_ONLY_FILES as readonly string[]).includes(rel)
	);
}

/** 只读域里"import 了一个可写符号"的全部证据。 */
function readPathWriteViolations(files: readonly string[] = READ_ONLY_FILES): string[] {
	const violations: string[] = [];
	for (const rel of files) {
		const file = load(rel);
		for (const imp of importsOf(file)) {
			const target = resolveRelative(rel, imp.spec);
			if (target === null) continue;
			const targetFile = load(target);
			const symbols = topLevelSymbols(targetFile);
			for (const name of imp.names) {
				for (const hit of reachableWrites(targetFile, name, symbols)) {
					violations.push(
						`${rel} imports ${name} from ${target} → 写调用 ${hit.file}:${String(hit.line)}（符号 ${hit.symbol}）`
					);
				}
			}
		}
	}
	return violations;
}

describe("guard: 迁移读写域（pi-onedev#195）", () => {
	const domainOnDisk = [
		...tsFilesUnder(path.join(ROOT, "src/migrate")).map((f) => repoRel(ROOT, f.rel)),
		"src/comments/move.ts",
		"src/tools/migrate.ts",
	].sort();

	it("读写域双向对账：磁盘上的迁移文件 == 只读域 ∪ 写域（新增文件必须改数据）", () => {
		expect(domainOnDisk).toEqual([...READ_ONLY_FILES, ...WRITE_FILES].sort());
	});

	it("🔴 只读域不存在 post/put/del/request 调用节点（零写入是结构事实）", () => {
		const sites = READ_ONLY_FILES.flatMap((rel) =>
			writeCallSites(load(rel)).map((hit) => `${rel}:${String(hit.line)} ${hit.snippet}`)
		);
		expect(sites).toEqual([]);
	});

	it("🔴 写域白名单：迁移面的每个写调用节点都在登记的写域文件里（且写域非空）", () => {
		const sites = domainOnDisk.flatMap((rel) =>
			writeCallSites(load(rel)).map((hit) => ({ rel, line: hit.line }))
		);
		expect(sites.length).toBeGreaterThan(0);
		const outside = sites.filter((s) => !(WRITE_FILES as readonly string[]).includes(s.rel));
		expect(outside).toEqual([]);
	});

	it("域外同形反证：任何源文件里的 cli.post 都会被同一判据检出", () => {
		const probe: Loaded = {
			rel: "src/migrate/zz-probe.ts",
			text: 'export async function probe(cli: any) { await cli.post("/issues", {}); }\n',
			sf: ts.createSourceFile(
				"zz-probe.ts",
				'export async function probe(cli: any) { await cli.post("/issues", {}); }\n',
				ts.ScriptTarget.Latest,
				true,
				ts.ScriptKind.TS
			),
		};
		expect(writeCallSites(probe)).toHaveLength(1);
	});

	it("反转判据：只读调用（get/getPaged）不算写（证明不是把所有 cli 调用一刀切）", () => {
		const text =
			'export async function probe(cli: any) { await cli.get("/issues"); await cli.getPaged("/issues"); }\n';
		const probe: Loaded = {
			rel: "src/migrate/zz-read.ts",
			text,
			sf: ts.createSourceFile("zz-read.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
		};
		expect(writeCallSites(probe)).toEqual([]);
	});

	it("W-5：只读域的 import 闭包非空且含已登记的共享读模块（防空集恒真）", () => {
		const deps = sharedDependencies();
		expect(deps).toEqual(
			expect.arrayContaining([
				"src/attachments/list.ts",
				"src/comments.ts",
				"src/issues/read.ts",
				"src/issues/ref.ts",
				// 评审 P1-1 把排期/预估工时接进快照：`src/iterations.ts` 成了新的共享读模块，
				// 它必须在闭包里，否则 194b 新引入的读取路径永远不到扫描范围内（W-5）。
				"src/iterations.ts",
			])
		);
		// 地板：闭包至少覆盖 10 个共享模块（漏扫会在数量上先露馅）。
		expect(deps.length).toBeGreaterThanOrEqual(10);
	});

	it("🔴 W-5：只读域 import 的符号（含同文件调用传递）都不得触达写入", () => {
		expect(readPathWriteViolations()).toEqual([]);
	});

	it("W-5 负控：合成样本里 import 的符号一旦（直接或间接）写，判据必须点名", () => {
		const writer: Loaded = {
			rel: "src/migrate/zz-writer.ts",
			text: [
				"export async function reader(cli: any) { return helper(cli); }",
				"async function helper(cli: any) { await cli.del('/issue-comments/1'); }",
			].join("\n"),
			sf: ts.createSourceFile(
				"zz-writer.ts",
				[
					"export async function reader(cli: any) { return helper(cli); }",
					"async function helper(cli: any) { await cli.del('/issue-comments/1'); }",
				].join("\n"),
				ts.ScriptTarget.Latest,
				true,
				ts.ScriptKind.TS
			),
		};
		const symbols = topLevelSymbols(writer);
		expect(reachableWrites(writer, "reader", symbols)).toEqual([
			{ file: "src/migrate/zz-writer.ts", symbol: "helper", line: 2 },
		]);
	});
});
