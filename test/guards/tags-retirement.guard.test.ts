/**
 * 守卫：旧复合标签字段（`wayfinder:*`）**已退役**——不允许以任何形式被重新引入
 * （pi-onedev#155）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要它（而不是「删掉引用就完事」）
 * ---------------------------------------------------------------------------
 * 删掉分支只会让**当下**没有引用；下一次有人「顺手把旧字段加回来做兼容」时，判据会
 * 悄悄变成双真相源（`#100` 已裁定：同一不变量只能有一个来源）。所以退役必须留一条
 * **结构性哨兵**，判据三层：
 *   ① `src/` **零**引用——AST 级（标识符 / 字符串字面量 / 对象键）+ 文本级（含注释）；
 *   ② `KNOWN_ISSUE_FIELDS` **精确相等**且不含该字段（文案由它渲染 ⇒ 工具面也不会再点名）；
 *   ③ `docs/` 与 `skills/` 不再用标签表达 wayfinder 身份，也不再教 `[wayfinder:map]` 标题前缀。
 *
 * ## 判据纪律（对齐 APPEND_SYSTEM 的 Q2 / C2 / Q5 / Q6）
 *   - **域由数据定义（Q2）**：扫描域是 `src/` / `docs/` / `skills/` 的**全部**文件（递归收集），
 *     没有白名单、没有行区间、没有前 N 个哨兵。
 *   - **防空集恒真**：每层都先断言扫描域非空（文件数 > 0、总行数 > 0），否则 `[]` 恒绿。
 *   - **负控可判别（C2）**：`scanTagsInText` / `scanTagsInAst` 是纯函数，用**合成夹具**
 *     证明它们真的能抓到 `Tags`（并点名行号），而不是永远返回空数组。
 *   - **精确计数（Q6）**：命中数必须恰好 `0`，不是「大致不含」。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const ts: typeof import("typescript") = createRequire(import.meta.url)("typescript");

/** 退役字段的 display name —— 本守卫是它**唯一**允许出现的地方。 */
const RETIRED_FIELD = "Tags";

const REPO_ROOT = path.resolve(new URL("../..", import.meta.url).pathname);
const SRC_DIR = "src";
const DOC_DIRS = ["docs", "skills"];

/** 递归收集某相对目录下的全部文件（按扩展名过滤；无白名单、无位置哨兵）。 */
function listFiles(relDir: string, ext: (name: string) => boolean): string[] {
	const out: string[] = [];
	const walk = (rel: string): void => {
		const abs = path.join(REPO_ROOT, rel);
		for (const entry of readdirSync(abs)) {
			const childRel = path.posix.join(rel, entry);
			const childAbs = path.join(REPO_ROOT, childRel);
			if (statSync(childAbs).isDirectory()) walk(childRel);
			else if (ext(entry)) out.push(childRel);
		}
	};
	walk(relDir);
	return out.sort();
}

function readText(rel: string): string {
	return readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

interface Hit {
	file: string;
	line: number;
	column: number;
	kind: "text" | "identifier" | "string-literal" | "property-name";
}

/** 文本级扫描（**含注释**）：字段名出现在注释里也是路标，会把读代码的人带回旧世界。 */
function scanTagsInText(file: string, text: string): Hit[] {
	const hits: Hit[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		let at = line.indexOf(RETIRED_FIELD);
		while (at !== -1) {
			hits.push({ file, line: i + 1, column: at + 1, kind: "text" });
			at = line.indexOf(RETIRED_FIELD, at + RETIRED_FIELD.length);
		}
	}
	return hits;
}

/** AST 级扫描：标识符 / 字符串字面量 / 属性名（语义位置的引用，不含注释）。 */
function scanTagsInAst(file: string, sourceText: string): Hit[] {
	const hits: Hit[] = [];
	const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
	const record = (node: ts.Node, kind: Hit["kind"]): void => {
		const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
		hits.push({ file, line: line + 1, column: character + 1, kind });
	};
	const visit = (node: ts.Node): void => {
		if (ts.isIdentifier(node) && node.text === RETIRED_FIELD) record(node, "identifier");
		else if (ts.isStringLiteral(node) && node.text === RETIRED_FIELD)
			record(node, "string-literal");
		else if (ts.isPropertyAssignment(node) && node.name.getText(sf) === RETIRED_FIELD)
			record(node, "property-name");
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return hits;
}

const describeHits = (hits: readonly Hit[]): string =>
	hits.map((h) => `${h.file}:${h.line}:${h.column} (${h.kind})`).join("\n");

describe("guard: 旧复合标签字段已退役（pi-onedev#155）", () => {
	it("扫描域非空：src/ 与 docs/+skills/ 都真的被扫到（防空集恒真）", () => {
		const srcFiles = listFiles(SRC_DIR, (n) => n.endsWith(".ts"));
		expect(srcFiles.length).toBeGreaterThan(50);
		const docFiles = DOC_DIRS.flatMap((d) => listFiles(d, (n) => n.endsWith(".md")));
		expect(docFiles.length).toBeGreaterThan(3);
	});

	it("① src/ 零引用（文本级，含注释）：命中数精确为 0", () => {
		const hits = listFiles(SRC_DIR, (n) => n.endsWith(".ts")).flatMap((file) =>
			scanTagsInText(file, readText(file))
		);
		expect(hits, `src/ 仍引用退役字段：\n${describeHits(hits)}`).toEqual([]);
	});

	it("① src/ 零引用（AST 级，以 AST 为准）：标识符 / 字面量 / 属性名全覆盖", () => {
		const files = listFiles(SRC_DIR, (n) => n.endsWith(".ts"));
		const hits = files.flatMap((file) => scanTagsInAst(file, readText(file)));
		expect(hits, `src/ 的 AST 仍引用退役字段：\n${describeHits(hits)}`).toEqual([]);
		// 扫描确实走了 AST（不是空转）：同一份纯函数在合成夹具上必须命中。
		expect(scanTagsInAst("synthetic.ts", `const f = { ${RETIRED_FIELD}: [] };`)).toHaveLength(2);
	});

	it("② KNOWN_ISSUE_FIELDS 精确相等且不含退役字段（文案由它渲染 ⇒ 工具面也不会再点名）", async () => {
		const known = await import(
			new URL("../../dist/issues/known-fields.js", import.meta.url).pathname
		);
		expect([...known.KNOWN_ISSUE_FIELDS]).toEqual(["Type", "Priority", "Build", "Assignees"]);
		expect([...known.KNOWN_ISSUE_FIELDS]).not.toContain(RETIRED_FIELD);
		expect(known.fieldsParamDescription()).not.toContain(RETIRED_FIELD);
	});

	it("③ docs/ 与 skills/ 不再用标签表达 wayfinder 身份（全域文本扫描）", () => {
		const files = DOC_DIRS.flatMap((d) => listFiles(d, (n) => n.endsWith(".md")));
		const hits = files.flatMap((file) => scanTagsInText(file, readText(file)));
		expect(hits, `文档仍提及退役字段：\n${describeHits(hits)}`).toEqual([]);
	});

	it("③ docs/ 与 skills/ 不再教 `[wayfinder:map]` 标题前缀（标题不参与判定）", () => {
		const files = DOC_DIRS.flatMap((d) => listFiles(d, (n) => n.endsWith(".md")));
		const offenders = files.filter((file) => /\[wayfinder:map\]/.test(readText(file)));
		expect(offenders, `文档仍在教标题前缀：\n${offenders.join("\n")}`).toEqual([]);
	});

	it("🔴 负控（C2）：纯扫描函数在合成夹具上点名命中行（不是恒绿的空转）", () => {
		const text = ["const a = 1;", `// 旧字段 ${RETIRED_FIELD} 不该回来`, ""].join("\n");
		const hits = scanTagsInText("synthetic.ts", text);
		expect(hits.map((h) => [h.line, h.kind])).toEqual([[2, "text"]]);
		const ast = scanTagsInAst("synthetic.ts", `const s = "${RETIRED_FIELD}";`);
		expect(ast.map((h) => h.kind)).toEqual(["string-literal"]);
	});
});
