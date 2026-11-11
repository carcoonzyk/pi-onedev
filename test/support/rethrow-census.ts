/**
 * 「翻译层重建」的语义 census（pi-onedev#181 轮 2 建；轮 4 重写判据并抽出以便**自测**）。
 *
 * ---------------------------------------------------------------------------
 * 契约
 * ---------------------------------------------------------------------------
 * 唯一重建点是 `src/errors.ts` 的 `translatedError`：凡「翻译后重抛/返回」的地方都必须
 * 经过它，否则 `code` 与 `cause` 一起蒸发（取消于是回落 UNKNOWN）。
 *
 * 判据必须是**语义**的：字面量 `new OneDevError(translateError(` 只挡内联形态，中转变量
 * （`const msg = translateError(err)`）与模板插值都会逃逸 —— r2 的 links.ts:132 正是前者。
 *
 * ---------------------------------------------------------------------------
 * 轮 4：判据自身的三个逃逸面（review r3 / P1-1，reviewer 用 M3 探针实测）
 * ---------------------------------------------------------------------------
 *   - **整文件豁免** `errors.ts`：那是唯一重建点与**全部文本包装器**的家，于是"在这个文件里
 *     再加一个 helper"是合法旁路（探针 D 全绿）。豁免粒度必须是**节点**（`translatedError`
 *     函数本体），不是文件名。
 *   - **漏掉包装器**：`batchItemError`（`translateError` 的包装器，6 处 batch 路径在用）的
 *     返回值同样是"已翻译文本"，不列入污点源 ⇒ `new OneDevError(batchItemError(err))` 逃逸
 *     （探针 B 全绿）。
 *   - **不传播本地函数返回值**：`function helper(e){ return translateError(e) }` 之后再
 *     `new OneDevError(helper(e))` 逃逸（探针 C 全绿）。
 *
 * 判据自身带样本自测（`test/guards/translated-rethrow.guard.test.ts` 的 self-census）：
 * 上面 4 个形态 + 2 个负控都是**会红的用例**，判据再退化就不可能蒙混。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript";

/** 生产扫描域：`src` 目录树下的 `.ts`（唯一事实域，见守卫的 P3 声明）。 */
export const SRC = path.resolve(import.meta.dirname, "../../src");
/** 唯一重建点所在的文件。豁免**不**按文件生效，见 {@link isRebuildPoint}。 */
export const REBUILD_POINT_FILE = path.join(SRC, "errors.ts");
/** 唯一重建点的函数名（豁免粒度 = 这个函数节点）。 */
const REBUILD_POINT_FN = "translatedError";

/**
 * 污点源：翻译层的**文案生产器**。
 *
 * `batchItemError` 是 `translateError` 的包装器（已翻译的 OneDevError 原样取 message，其余
 * 走 translateError），返回值同样是"已翻译文本" —— 漏掉它就等于给
 * `new OneDevError(batchItemError(err), …)` 开一条合法旁路（review r3 探针 B）。
 */
const TAINT_SOURCES: ReadonlySet<string> = new Set(["translateError", "batchItemError"]);

/** 一个待判定的源文件（真实 src 走默认扫描；自测样本走内存构造）。 */
export interface SourceUnit {
	/** 用于产出 `file:line`；绝对路径时按 {@link SRC} 收敛成相对路径。 */
	path: string;
	text: string;
}

/** 读生产扫描域（`src` 目录树，递归，只取 `.ts`）。 */
function readSourceUnits(root: string = SRC): SourceUnit[] {
	const out: SourceUnit[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".ts")) {
				out.push({ path: full, text: readFileSync(full, "utf8") });
			}
		}
	};
	walk(root);
	return out;
}

/**
 * 语义 census：返回违规站点（`file:line`）。
 *
 * 污点规则（三件）：① 初始值（传递地）含污点调用的局部变量是"已翻译文本"；② 本地函数
 * 声明的**返回表达式**把污点传播到该函数名（`helper(e){return translateError(e)}`）；③ 污点源
 * 集合含 `translateError` **与** `batchItemError`（{@link TAINT_SOURCES}）。
 * `new OneDevError(<第 1 实参>)` 的实参若（内联/变量/模板插值/本地 helper 返回值）带污点 ⇒
 * 绕过唯一重建点。唯一豁免：`errors.ts` 里 `translatedError` **函数节点**本体。
 */
export function censusOffenders(units: readonly SourceUnit[] = readSourceUnits()): string[] {
	const out: string[] = [];
	for (const unit of units) {
		const sf = ts.createSourceFile(
			unit.path,
			unit.text,
			ts.ScriptTarget.ES2022,
			true,
			ts.ScriptKind.TS
		);
		const tainted = taintedNames(sf);
		const visit = (node: ts.Node): void => {
			// 豁免粒度是**节点**：唯一重建点的函数体内部当然会调 translateError。
			if (isRebuildPoint(unit, node)) return;
			if (
				ts.isNewExpression(node) &&
				ts.isIdentifier(node.expression) &&
				node.expression.text === "OneDevError" &&
				node.arguments !== undefined &&
				node.arguments.length > 0
			) {
				const arg = node.arguments[0];
				if (arg !== undefined && isTainted(arg, tainted)) {
					const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
					const rel = path.relative(SRC, unit.path).split(path.sep).join("/");
					out.push(`${rel}:${String(line + 1)}`);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(sf);
	}
	return out.sort();
}

/**
 * 是否「唯一重建点」本体：只有 `errors.ts` 里的 `translatedError` **函数节点**。
 *
 * 🔴 上一版在这里比较的是文件名并 `continue` 整份文件 —— 于是在唯一重建点的家里新增
 * 第二个 helper 是合法旁路（review r3 探针 D）。
 */
function isRebuildPoint(unit: SourceUnit, node: ts.Node): boolean {
	if (path.resolve(unit.path) !== REBUILD_POINT_FILE) return false;
	return ts.isFunctionDeclaration(node) && node.name?.text === REBUILD_POINT_FN;
}

/** 表达式是否带污点：污点调用本身 / 引用已污点名字 / 任一子表达式带污点（模板插值、拼接）。 */
function isTainted(node: ts.Node, names: ReadonlySet<string>): boolean {
	if (
		ts.isCallExpression(node) &&
		ts.isIdentifier(node.expression) &&
		(TAINT_SOURCES.has(node.expression.text) || names.has(node.expression.text))
	) {
		return true;
	}
	if (ts.isIdentifier(node) && names.has(node.text)) return true;
	let found = false;
	node.forEachChild((child) => {
		if (!found && isTainted(child, names)) found = true;
	});
	return found;
}

/**
 * 文件内污点闭包：把「变量定义」与「本地函数声明的返回值」放在同一张定义表里做不动点。
 *
 * 函数形态取 return 表达式（含箭头函数简写体）；不深入嵌套函数（它们的 return 属于别人）。
 */
function taintedNames(sf: ts.SourceFile): Set<string> {
	const defs: Array<[ts.Identifier, readonly ts.Node[]]> = [];
	const visit = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node)) {
			if (ts.isIdentifier(node.name) && node.initializer !== undefined)
				defs.push([node.name, valuesOf(node.initializer)]);
		} else if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isIdentifier(node.left)
		) {
			defs.push([node.left, valuesOf(node.right)]);
		} else if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
			defs.push([node.name, valuesOf(node)]);
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);

	const tainted = new Set<string>();
	let grew = true;
	while (grew) {
		grew = false;
		for (const [name, values] of defs) {
			if (tainted.has(name.text)) continue;
			if (values.some((value) => isTainted(value, tainted))) {
				tainted.add(name.text);
				grew = true;
			}
		}
	}
	return tainted;
}

/** 一个定义的取值表达式集合：函数/箭头取 return 表达式；其余就是它自己。 */
function valuesOf(node: ts.Node): readonly ts.Node[] {
	if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
		const out: ts.Node[] = [];
		collectReturns(node.body, out);
		return out;
	}
	return [node];
}

/** 收集 return 表达式（不深入嵌套函数：它们的 return 属于别人）。 */
function collectReturns(body: ts.ConciseBody | undefined, out: ts.Node[]): void {
	if (body === undefined) return;
	if (!ts.isBlock(body)) {
		out.push(body);
		return;
	}
	const walk = (node: ts.Node): void => {
		if (ts.isReturnStatement(node)) {
			if (node.expression !== undefined) out.push(node.expression);
			return;
		}
		if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))
			return;
		node.forEachChild(walk);
	};
	body.forEachChild(walk);
}
