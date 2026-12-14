/**
 * 父锚点谓词（`any "Parent Issue" matching (…)`）的**全仓源码 census**（pi-onedev#226）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要它
 * ---------------------------------------------------------------------------
 * `parentAnchorClause`（`src/issues/ready-query.ts`）是父锚点谓词的唯一事实源，但
 * `src/issues/topology.ts` 的 `anchor()` + `childQuery`（`get_sub_issues` 读路径）曾手抄
 * 同一段 DSL。两者字节可等价 ⇒ 行为测试与「对产出的 query 字符串做比对」的守卫都恒绿，
 * 改一处漏另一处不会红。判据因此必须落在**源码结构**上，且扫描域覆盖全仓（不只 frontier
 * 那几个模块），违规必须点名 file:line。
 *
 * ---------------------------------------------------------------------------
 * 判据
 * ---------------------------------------------------------------------------
 * 1. 扫描域：递归仓库根的 `.ts` / `.mjs` 源码（跳过 node_modules/dist/.git/.pi）——
 *    src + scripts + test 全在域内，不手写单路径。
 * 2. 站点：AST 里的字符串/模板字面量，其静态骨架包含**带双引号的 DSL 文本**
 *    `"Parent Issue"`（link 名数据 `Parent Issue` 没有引号，不算；注释不是字面量，不算）。
 * 3. 分类：
 *    - **test 域**（`test/**`）字面量是期望值/负控夹具（消费者），不算生产者；
 *    - **生产域**（其余全部）：唯一允许的站点是 `src/issues/ready-query.ts` 的
 *      `parentAnchorClause` 函数体内那一个；其他任何站点（含同文件函数体外）⇒ 违规。
 * 4. 违规渲染：`anchor-clause-not-single-source:<rel>:<line>`。
 *
 * 判据是纯函数（输入 SourceFileLike[]，输出结构化站点），守卫与负控共用同一份实现。
 */
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

import type { NodeHit, SourceFileLike } from "./source-census.js";

const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");

/** 唯一事实源：父锚点谓词的唯一生产者（文件 + 函数名；函数体外的同形字面量同样违规）。 */
export const ANCHOR_SINGLE_SOURCE = {
	rel: "src/issues/ready-query.ts",
	fn: "parentAnchorClause",
} as const;

/** 违规谓词名（与 `frontier-recursion.guard.test.ts` 的 query 形态判据同名同义）。 */
export const ANCHOR_CLAUSE_PROBLEM = "anchor-clause-not-single-source";

/** DSL 语法的父侧 link spec 名（**带双引号**；link 名数据里的 `Parent Issue` 不算谓词片段）。 */
const ANCHOR_DSL_TEXT = '"Parent Issue"';

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".pi"]);
const SOURCE_EXT = /\.(?:ts|mjs)$/;

/** 递归收集仓库源码（`.ts` / `.mjs`），`rel` 为仓库根相对 POSIX 路径。 */
export function repoSourceFiles(root: string): SourceFileLike[] {
	const out: SourceFileLike[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (SKIP_DIRS.has(entry.name)) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (SOURCE_EXT.test(entry.name)) {
				out.push({
					rel: path.relative(root, full).split(path.sep).join("/"),
					text: readFileSync(full, "utf8"),
				});
			}
		}
	};
	walk(root);
	return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** 字面量的静态骨架：模板表达式的插值洞记作 `${…}`（只取字面文本部分）。 */
function literalSkeleton(node: import("typescript").Node): string | undefined {
	if (ts.isStringLiteralLike(node)) return node.text;
	if (ts.isTemplateExpression(node)) {
		return [node.head.text, ...node.templateSpans.map((span) => `\${…}${span.literal.text}`)].join(
			""
		);
	}
	return undefined;
}

/** 最内层具名函数（函数体内的字面量归它；匿名函数/顶层 ⇒ undefined）。 */
function enclosingFunctionName(node: import("typescript").Node): string | undefined {
	let cur = node.parent as import("typescript").Node | undefined;
	while (cur !== undefined) {
		if (
			ts.isFunctionDeclaration(cur) ||
			ts.isFunctionExpression(cur) ||
			ts.isMethodDeclaration(cur)
		) {
			return cur.name !== undefined && ts.isIdentifier(cur.name) ? cur.name.text : undefined;
		}
		if (ts.isArrowFunction(cur)) {
			const parent = cur.parent as import("typescript").Node | undefined;
			return parent !== undefined &&
				ts.isVariableDeclaration(parent) &&
				ts.isIdentifier(parent.name)
				? parent.name.text
				: undefined;
		}
		cur = cur.parent as import("typescript").Node | undefined;
	}
	return undefined;
}

export interface AnchorClauseSite extends NodeHit {
	/** 最内层具名函数名（唯一事实源判据按**函数体**，不是按文件白名单）。 */
	enclosingFunction?: string;
	/** `test/**` 域：字面量是期望值/负控夹具（消费者），不是生产者。 */
	testDomain: boolean;
	/** 唯一事实源 `parentAnchorClause` 函数体内的那一个站点。 */
	canonical: boolean;
}

function visit(node: import("typescript").Node, fn: (n: import("typescript").Node) => void): void {
	fn(node);
	node.forEachChild((child) => {
		visit(child, fn);
	});
}

/** 全仓（或给定源集合）里的父锚点 DSL 字面量站点。 */
export function anchorClauseSites(files: readonly SourceFileLike[]): AnchorClauseSite[] {
	const sites: AnchorClauseSite[] = [];
	for (const file of files) {
		const sf = ts.createSourceFile(
			file.rel,
			file.text,
			ts.ScriptTarget.Latest,
			true,
			file.rel.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS
		);
		visit(sf, (node) => {
			const skeleton = literalSkeleton(node);
			if (skeleton === undefined || !skeleton.includes(ANCHOR_DSL_TEXT)) return;
			const enclosingFunction = enclosingFunctionName(node);
			sites.push({
				rel: file.rel,
				line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
				snippet: node.getText(sf).replace(/\s+/g, " ").slice(0, 120),
				...(enclosingFunction === undefined ? {} : { enclosingFunction }),
				testDomain: file.rel.startsWith("test/"),
				canonical:
					file.rel === ANCHOR_SINGLE_SOURCE.rel && enclosingFunction === ANCHOR_SINGLE_SOURCE.fn,
			});
		});
	}
	return sites;
}

/** 生产域的违规站点：除唯一事实源函数体外的任何生产者。 */
export function anchorClauseViolations(files: readonly SourceFileLike[]): AnchorClauseSite[] {
	return anchorClauseSites(files).filter((site) => !site.testDomain && !site.canonical);
}

/** 违规点名：`anchor-clause-not-single-source:<rel>:<line>`。 */
export function anchorViolationLine(site: Pick<AnchorClauseSite, "rel" | "line">): string {
	return `${ANCHOR_CLAUSE_PROBLEM}:${site.rel}:${site.line}`;
}
