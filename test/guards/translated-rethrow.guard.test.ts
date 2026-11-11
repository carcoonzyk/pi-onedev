/**
 * 守卫：翻译层重建不得丢掉「取消」这一病因（pi-onedev#181 轮 2 / review P1-1）。
 *
 * ---------------------------------------------------------------------------
 * 病史（第一轮 reviewer 实测复现）
 * ---------------------------------------------------------------------------
 * 第一轮只修了 `envelopeCode`（`CANCELLED → CANCELLED`）与 `classifyErrorCode` 的 cause
 * 分支，并在工具守卫里为四个工具各跑**一个 list 形状动作**——于是看起来"四工具全覆盖"。
 * 但调用方看到的信封由**业务层重建出来的 OneDevError** 决定，而这些重建点写的是
 * `new OneDevError(translateError(err), status, true)`：`code` 与 `cause` 一起蒸发。
 * 实测：`addComment` / `createIssue` / `listIssueWorks` / `listIssueChanges` 取消后
 * 全部 `code:"UNKNOWN"`、`cause:undefined`，只有同族的 `listComments`（走保留 cause 的
 * `query.ts`）是 CANCELLED。
 *
 * 判据（逐站点，不是只跑一条代表动作）：
 *   对每一个重建点注入**真正的** `cancelledError()`，断言调用方拿到的信封
 *   `code === "CANCELLED"`（信封是唯一可分支的字段，cause 不进行信封），且诊断面的
 *   `cause.code === "CANCELLED"` 也还在。**一个站点一条用例** ⇒ 只把某一个站点改回
 *   裸重建，恰好红它那一行。
 *
 * 外加 census：`src/` 里不得再出现 `new OneDevError(translateError(`——翻译层重建的唯一
 * 构造点是 `errors.ts` 的 `translatedError`。新增站点漏接时这里当场红。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { listIssueChanges } from "../../src/audit.js";
import type { OneDevClient } from "../../src/client.js";
import { addComment } from "../../src/comments.js";
import { errorEnvelope, translatedError } from "../../src/errors.js";
import { createIssue } from "../../src/issues/create.js";
import { fieldWriteFailure } from "../../src/issues/field-errors.js";
import { listIssuesDetailed } from "../../src/issues/query.js";
import {
	getIteration,
	listIssueIterations,
	listIterations,
	setIssueIterations,
} from "../../src/iterations.js";
import { addLink } from "../../src/links.js";
import { cancelledError, protocolError } from "../../src/protocol/errors.js";
import { OneDevError } from "../../src/runtime/error.js";
import { listIssueWorks, logIssueWork, setOwnEstimatedTime } from "../../src/worklog.js";

const SRC = path.resolve(import.meta.dirname, "../../src");

/**
 * 取消客户端：**任何**契约调用都抛真正的 `cancelledError()`。
 *
 * 用 Proxy 而不是逐个写方法：站点新增一次上游调用时，本夹具仍然把它打断在同一族错误上，
 * 于是"用例因为夹具不认识新方法而绿"这种假绿不会发生。
 */
function cancelledClient(): OneDevClient {
	const boom = (): never => {
		throw cancelledError();
	};
	return new Proxy({} as Record<string, unknown>, {
		// `then` 必须是 undefined：否则 it 可能被当成 thenable 展开。
		get: (_target, prop) => (prop === "then" ? undefined : boom),
	}) as unknown as OneDevClient;
}

/** 断言：该站点把取消原样交到信封（code）与诊断面（cause）上。 */
async function expectCancelled(run: (cli: OneDevClient) => Promise<unknown>): Promise<void> {
	const err = await run(cancelledClient()).catch((e: unknown) => e);
	expect(err, "该站点没有以 OneDevError 失败").toBeInstanceOf(OneDevError);
	expect(
		errorEnvelope(err),
		"信封 code 不是 CANCELLED（调用方无法与真实未知错误分支）"
	).toMatchObject({
		status: "error",
		code: "CANCELLED",
	});
	const one = err as OneDevError;
	expect(one.cause?.code, "诊断面的 cause 也被丢了").toBe("CANCELLED");
	expect(one.cause?.phase).toBe("request");
	// 翻译层不得把病因文案改写成别的东西（取消必须仍可被人读到）。
	expect(one.message.toLowerCase()).toContain("cancel");
}

/**
 * 重建点清单：`[站点, 驱动]`。站点名带 file:line，便于代码漂移时对照。
 * 顺序与 reviewer P1-1 的清单一致（9 处）+ 同族的 `setIssueIterations` /
 * `fieldWriteFailure` + 已经正确的 `query.ts`（回归保护）。
 */
const SITES: Array<[string, (cli: OneDevClient) => Promise<unknown>]> = [
	[
		"src/comments.ts:63 addComment",
		(cli) => addComment(cli, { ref: "demo/proj#2", content: "hi" }),
	],
	["src/issues/create.ts:75 createIssue", (cli) => createIssue(cli, { projectId: 1, title: "t" })],
	["src/audit.ts:433 listIssueChanges", (cli) => listIssueChanges(cli, { ref: "demo/proj#2" })],
	["src/iterations.ts:98 listIterations", (cli) => listIterations(cli, { project: "demo/proj" })],
	["src/iterations.ts:107 getIteration", (cli) => getIteration(cli, 7)],
	[
		"src/iterations.ts:165 listIssueIterations",
		(cli) => listIssueIterations(cli, { ref: "demo/proj#2" }),
	],
	[
		"src/iterations.ts:208 setIssueIterations",
		(cli) => setIssueIterations(cli, { ref: "demo/proj#2", iterationIds: [7] }),
	],
	["src/worklog.ts:108 listIssueWorks", (cli) => listIssueWorks(cli, { ref: "demo/proj#2" })],
	[
		"src/worklog.ts:165 logIssueWork",
		(cli) => logIssueWork(cli, { ref: "demo/proj#2", minutes: 30 }),
	],
	[
		"src/worklog.ts:189 setOwnEstimatedTime",
		(cli) => setOwnEstimatedTime(cli, { ref: "demo/proj#2", minutes: 60 }),
	],
	[
		"src/issues/field-errors.ts:184 fieldWriteFailure",
		(cli) => fieldWriteFailure(cli, { Priority: "Major" }, cancelledError()),
	],
	["src/issues/query.ts:135 listIssuesDetailed", (cli) => listIssuesDetailed(cli, {})],
	// 🔴 review r2 / P1-1 第 15 站点：这条 catch 曾经先 `const msg = translateError(err)` 再
	// `new OneDevError(msg…)` —— 字面量 census 挡不住的**中转形态**。两条用例分别钉住
	// "原样重抛"（specId 1/2）与"追加自定义 spec 提示"（relation ⇒ specId 3）两个分支。
	[
		"src/links.ts:132 addLink（specId 2，原样重抛）",
		(cli) => addLink(cli, { source: "demo/proj#2", target: "demo/proj#1", specId: 2 }),
	],
	[
		"src/links.ts:132 addLink（relation ⇒ specId 3，追加 customSpec 提示）",
		(cli) =>
			addLink(cli, {
				source: "demo/proj#2",
				target: "demo/proj#1",
				relation: "blocked_by",
			}),
	],
];

describe("guard: 取消在每个 OneDevError 重建点都保住信封 code（pi-onedev#181）", () => {
	it.each(SITES)("%s ⇒ 信封 CANCELLED + cause CANCELLED", async (_site, run) => {
		await expectCancelled(run);
	});

	it("🔴 census：src/ 里没有一处把 `translateError(…)` 的产物喂给 `new OneDevError(…)`", () => {
		// 判据是**语义**的（review r2 / P3）：字面量 `new OneDevError(translateError(` 只能挡住
		// 内联形态，中转变量（`const msg = translateError(err)` 再 `new OneDevError(msg…)`）与
		// 模板插值（`\`…${translateError(err)}…\``）都会逃逸——上一轮的 links.ts:132 正是前者。
		// 故这里用 TypeScript AST 做文件内污点传播，判据与 "唯一重建点" 契约同义。
		expect(censusOffenders(), "这些站点绕过了 errors.ts 的唯一重建点（会丢 code/cause）").toEqual(
			[]
		);
	});

	it("🔴 唯一重建点一并搬 hint（review r2 / W-2）：诊断提示不因重建而蒸发", () => {
		const source = protocolError("RUNTIME_BUSY", "队列已满", { hint: "稍后重试或减小并发" });
		const rebuilt = translatedError(source);
		expect(rebuilt.hint).toBe("稍后重试或减小并发");
		expect(rebuilt.code).toBe("UPSTREAM");
		expect(rebuilt.cause?.code).toBe("RUNTIME_BUSY");
	});
});

/**
 * 语义 census：返回违规站点（`file:line`）。
 *
 * 污点规则：局部变量的初始值若（传递地）含 `translateError(…)` 调用，该变量即"已翻译
 * 文本"；`new OneDevError(<第 1 实参>)` 里内联调用它或引用这类变量 ⇒ 绕过唯一重建点。
 * `errors.ts` 是唯一允许的构造点（`translatedError` 本体）。
 */
function censusOffenders(): string[] {
	const out: string[] = [];
	for (const file of walk(SRC)) {
		if (path.resolve(file) === path.join(SRC, "errors.ts")) continue;
		const text = readFileSync(file, "utf8");
		const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
		const tainted = taintedNames(sf);
		const visit = (node: ts.Node): void => {
			if (
				ts.isNewExpression(node) &&
				ts.isIdentifier(node.expression) &&
				node.expression.text === "OneDevError" &&
				node.arguments !== undefined &&
				node.arguments.length > 0
			) {
				const arg = node.arguments[0];
				if (arg !== undefined && (containsTranslateError(arg) || referencesAny(arg, tainted))) {
					const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
					out.push(`${path.relative(SRC, file).split(path.sep).join("/")}:${String(line + 1)}`);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(sf);
	}
	return out.sort();
}

function containsTranslateError(node: ts.Node): boolean {
	if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
		if (node.expression.text === "translateError") return true;
	}
	let found = false;
	node.forEachChild((child) => {
		if (!found && containsTranslateError(child)) found = true;
	});
	return found;
}

function referencesAny(node: ts.Node, names: ReadonlySet<string>): boolean {
	if (names.size === 0) return false;
	if (ts.isIdentifier(node) && names.has(node.text)) return true;
	let found = false;
	node.forEachChild((child) => {
		if (!found && referencesAny(child, names)) found = true;
	});
	return found;
}

/** 文件内污点传播：初始值含 translateError（或引用已污点变量）的局部名 → 传递闭包。 */
function taintedNames(sf: ts.SourceFile): Set<string> {
	const pairs: Array<[ts.Node, ts.Expression | undefined]> = [];
	const collect = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node)) pairs.push([node.name, node.initializer]);
		else if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isIdentifier(node.left)
		) {
			pairs.push([node.left, node.right]);
		}
		node.forEachChild(collect);
	};
	collect(sf);
	const tainted = new Set<string>();
	let grew = true;
	while (grew) {
		grew = false;
		for (const [name, init] of pairs) {
			if (init === undefined || !ts.isIdentifier(name) || tainted.has(name.text)) continue;
			if (containsTranslateError(init) || referencesAny(init, tainted)) {
				tainted.add(name.text);
				grew = true;
			}
		}
	}
	return tainted;
}

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}
