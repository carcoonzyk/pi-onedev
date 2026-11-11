/**
 * 守卫：翻译层**原地**翻译 —— 错误对象身份不变 ⇒ `cause`/`code` 物理上不可能丢（pi-onedev#181 轮 5）。
 *
 * ---------------------------------------------------------------------------
 * 病史（同一机制四次逃逸，全部由独立 reviewer 实测）
 * ---------------------------------------------------------------------------
 * r1 只修 `envelopeCode` + `classifyErrorCode` 的 cause 分支 ⇒ 9 处 `new OneDevError(translateError(err))`
 * 仍把 code/cause 蒸发（`addComment` / `createIssue` / `listIssueWorks` 取消后 `code:"UNKNOWN"`）。
 * r2 收敛到"唯一重建点" `translatedError`，但 census 只认字面量 ⇒ `const msg = translateError(err)`
 * 中转形态逃逸（links.ts）。r3 换成 AST 污点传播，但整文件豁免 `errors.ts`、漏 `batchItemError`、
 * 不传播本地 helper ⇒ 三个同义探针全绿。r4 补上那三条，reviewer 用**两个新文件**（与
 * `batchItemError` 同形的 `describeFailure`、`import { translateError as tr }`）再次绕过 ——
 * `8 passed | 15 skipped` 全绿。
 *
 * 结论（r5 的唯一方向）：**病灶不是 census 不够聪明，是"重建"这个机制本身**。只要还在
 * `new OneDevError(翻译后的文本, …)`，cause/code 就可能被下一代人写丢，而任何"按名字识别
 * wrapper / 污点传播"的静态判据都能被新写法绕过。所以 r5 把重建删掉：
 *   - `OneDevError` 的 `code` / `cause` / `status` 是 **readonly**（构造后不可写）；
 *   - 翻译层 `translateInPlace(err)` **原地**改 `message` / `translated` / `hint` 并返回**同一引用**。
 *     ⇒ 想丢 cause 得先删掉整个对象的字段，类型层不允许；改写文案却"顺手"丢病因不再是可写的代码形态。
 *   - 于是 r4 的两个逃逸（新文件同形 wrapper / 别名 import）**不再可能落地**：它们都要求一个
 *     `new OneDevError(<已经翻译过的文本>, …)` 的重建点存在；现在唯一的构造点只服务
 *     "输入根本不是 OneDevError"（那种输入没有 cause/code 可丢）。
 *
 * ---------------------------------------------------------------------------
 * 判据（全部是**行为**的，不再有 census）
 * ---------------------------------------------------------------------------
 *   1. 代表性路径逐站点：注入**真正的** `cancelledError()`，断言调用方拿到的信封
 *      `code === "CANCELLED"`、诊断面 `cause.code === "CANCELLED"`，且**抛出的对象就是夹具抛出的
 *      那个实例**（`toBe`）。身份断言是结构性判据：重建 ⇒ 当场红。
 *   2. batch 条目：`closeIssue` 的条目 `code`、`addCommentsBatch` 的条目文案（不嵌套翻译）。
 *   3. 一条**形态级窄检查**（tripwire，不是证明）：`new OneDevError(<首参>)` 的首参不得是
 *      `translateError(...)` / `batchItemError(...)` 这类**直呼**翻译调用。它只挡最直接的复发形态，
 *      不追别名、不做污点传播 —— 真正的保证是第 1 条的**身份不变**。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { listIssueChanges } from "../../src/audit.js";
import type { OneDevClient } from "../../src/client.js";
import { addComment, addCommentsBatch } from "../../src/comments.js";
import { errorEnvelope, translateInPlace } from "../../src/errors.js";
import { createIssue } from "../../src/issues/create.js";
import { fieldWriteFailure } from "../../src/issues/field-errors.js";
import { listIssuesDetailed } from "../../src/issues/query.js";
import { closeIssue } from "../../src/issues/transition.js";
import { updateIssue } from "../../src/issues/update.js";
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

/** 取消夹具：**记下每一个真的抛出去的错误实例**，供身份断言（`toBe`）使用。 */
interface CancelWorld {
	cli: OneDevClient;
	/** 按抛出顺序记录的错误实例。 */
	thrown: OneDevError[];
	/** 造一个记录在案、但不抛的取消错误（给"由调用方传入错误"的站点用）。 */
	make(): OneDevError;
}

/**
 * 任何契约调用都抛真正的 `cancelledError()`。
 *
 * 用 Proxy 而不是逐个写方法：站点新增一次上游调用时夹具仍然打断在同一族错误上，
 * 于是"用例因为夹具不认识新方法而绿"这种假绿不会发生。
 */
function cancelledClient(): CancelWorld {
	const thrown: OneDevError[] = [];
	const make = (): OneDevError => {
		const err = cancelledError();
		thrown.push(err);
		return err;
	};
	const boom = (): never => {
		throw make();
	};
	const cli = new Proxy({} as Record<string, unknown>, {
		// `then` 必须是 undefined：否则 it 可能被当成 thenable 展开。
		get: (_target, prop) => (prop === "then" ? undefined : boom),
	}) as unknown as OneDevClient;
	return { cli, thrown, make };
}

/**
 * 断言：该站点把取消**原样**交到调用方。
 *
 * 三条：① 抛出的就是夹具那个实例（翻译层没有重建对象）；② 信封 code；③ 诊断面 cause。
 */
async function expectCancelled(
	world: CancelWorld,
	run: (w: CancelWorld) => Promise<unknown>
): Promise<void> {
	const err = await run(world).catch((e: unknown) => e);
	expect(err, "该站点没有以 OneDevError 失败").toBeInstanceOf(OneDevError);
	const failed = err as OneDevError;
	// 先钉**行为**（调用方可见的面），再钉**结构**（同一引用）——两条都要有判别力。
	expect(
		errorEnvelope(failed),
		"信封 code 不是 CANCELLED（调用方无法与真实未知错误分支）"
	).toMatchObject({ status: "error", code: "CANCELLED" });
	expect(failed.code, "信封 code 在病因面就丢了").toBe("CANCELLED");
	expect(failed.cause?.code, "诊断面的 cause 也被丢了").toBe("CANCELLED");
	expect(failed.cause?.phase).toBe("request");
	// 翻译层不得把病因文案改写成别的东西（取消必须仍可被人读到）。
	expect(failed.message.toLowerCase()).toContain("cancel");
	// 🔴 结构性判据：翻译层不得重建错误对象。同一引用 ⇒ `status`/`code`/`cause` 连"搬"都不用搬。
	const origin = world.thrown[world.thrown.length - 1];
	expect(failed, "翻译层重建了错误对象（重建点上 cause/code 就可能被写丢）").toBe(origin);
}

/**
 * 站点清单：`[站点, 驱动]`。站点名带 file:line，便于代码漂移时对照。
 * 顺序与历史 reviewer 的清单一致（r1 的 9 处 + 同族 + 已正确的 query/update 回归保护）。
 */
const SITES: Array<[string, (w: CancelWorld) => Promise<unknown>]> = [
	[
		"src/comments.ts:63 addComment",
		(w) => addComment(w.cli, { ref: "demo/proj#2", content: "hi" }),
	],
	["src/issues/create.ts:75 createIssue", (w) => createIssue(w.cli, { projectId: 1, title: "t" })],
	["src/audit.ts:433 listIssueChanges", (w) => listIssueChanges(w.cli, { ref: "demo/proj#2" })],
	["src/iterations.ts:98 listIterations", (w) => listIterations(w.cli, { project: "demo/proj" })],
	["src/iterations.ts:107 getIteration", (w) => getIteration(w.cli, 7)],
	[
		"src/iterations.ts:165 listIssueIterations",
		(w) => listIssueIterations(w.cli, { ref: "demo/proj#2" }),
	],
	[
		"src/iterations.ts:208 setIssueIterations",
		(w) => setIssueIterations(w.cli, { ref: "demo/proj#2", iterationIds: [7] }),
	],
	["src/worklog.ts:108 listIssueWorks", (w) => listIssueWorks(w.cli, { ref: "demo/proj#2" })],
	[
		"src/worklog.ts:165 logIssueWork",
		(w) => logIssueWork(w.cli, { ref: "demo/proj#2", minutes: 30 }),
	],
	[
		"src/worklog.ts:189 setOwnEstimatedTime",
		(w) => setOwnEstimatedTime(w.cli, { ref: "demo/proj#2", minutes: 60 }),
	],
	[
		"src/issues/field-errors.ts:183 fieldWriteFailure",
		(w) => fieldWriteFailure(w.cli, { Priority: "Major" }, w.make()),
	],
	["src/issues/query.ts:134 listIssuesDetailed", (w) => listIssuesDetailed(w.cli, {})],
	[
		"src/links.ts:136 addLink（specId 2，原样重抛）",
		(w) => addLink(w.cli, { source: "demo/proj#2", target: "demo/proj#1", specId: 2 }),
	],
	[
		"src/links.ts:136 addLink（relation ⇒ specId 3，追加 customSpec 提示）",
		(w) =>
			addLink(w.cli, {
				source: "demo/proj#2",
				target: "demo/proj#1",
				relation: "blocked_by",
			}),
	],
	[
		"src/issues/update.ts:367 updateIssue（已翻译对象原样放行）",
		(w) => updateIssue(w.cli, "demo/proj#2", { title: "t" }),
	],
];

describe("guard: 取消在每个「翻译后重抛」站点都保住信封 code 与 cause（原地翻译）", () => {
	it.each(SITES)("%s ⇒ 信封 CANCELLED + cause CANCELLED + 同一实例", async (_site, run) => {
		await expectCancelled(cancelledClient(), run);
	});
});

describe("guard: batch 条目不吞病因、不嵌套翻译", () => {
	it("closeIssue 批内条目：取消 ⇒ item.code === CANCELLED", async () => {
		const w = cancelledClient();
		const out = await closeIssue(w.cli, ["demo/proj#2"], { defaultProject: "demo/proj" });
		expect(out.failed, `批量关单把取消吞成了成功：${JSON.stringify(out)}`).toBe(1);
		const item = out.results[0] as { ref: string; code?: string; message?: string };
		expect(item.ref).toBe("demo/proj#2");
		expect(item.code, "批内条目只剩一句文案、病因塌缩成 UNKNOWN").toBe("CANCELLED");
		expect((item.message ?? "").toLowerCase()).toContain("cancel");
	});

	it("addCommentsBatch 条目：取消 ⇒ 文案只翻译一次（不嵌套）", async () => {
		const w = cancelledClient();
		const out = await addCommentsBatch(w.cli, [{ ref: "demo/proj#2", content: "hi" }]);
		expect(out.failed).toBe(1);
		const msg = out.results[0]?.error ?? "";
		expect(msg.toLowerCase()).toContain("cancel");
		expect(msg.split("request cancelled").length - 1, `批量文案被翻译了两次：${msg}`).toBe(1);
	});
});

describe("translateInPlace：只动呈现层，病因字段留在同一对象上", () => {
	it("同一引用 + hint 保留 + 分类不变", () => {
		const source = protocolError("RUNTIME_BUSY", "队列已满", { hint: "稍后重试或减小并发" });
		const same = translateInPlace(source);
		expect(same, "原地翻译返回了新对象 ⇒ 重建机制又回来了").toBe(source);
		expect(same.hint).toBe("稍后重试或减小并发");
		expect(same.code).toBe("UPSTREAM");
		expect(same.cause?.code).toBe("RUNTIME_BUSY");
		expect(same.translated).toBe(true);
	});

	it("hint / 文案装饰只动文案面（cause/code 不变）", () => {
		const source = cancelledError();
		const same = translateInPlace(source, {
			hint: "补偿写必须成对落地",
			message: (msg) => `就地编辑已生效但更正评论写入失败（${msg}）`,
		});
		expect(same).toBe(source);
		expect(same.message.startsWith("就地编辑已生效但更正评论写入失败")).toBe(true);
		expect(same.hint).toBe("补偿写必须成对落地");
		expect(same.code).toBe("CANCELLED");
		expect(same.cause?.code).toBe("CANCELLED");
	});

	it("输入不是 OneDevError 时才新建（这是转换，不是重建）", () => {
		const out = translateInPlace(new Error("HTTP 404: issue not found"));
		expect(out).toBeInstanceOf(OneDevError);
		expect(out.message).toContain("工单未找到");
		expect(out.translated).toBe(true);
		expect(out.cause).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// 形态级窄检查（tripwire）：`new OneDevError(` 的首参不得是**直呼**翻译调用
// ---------------------------------------------------------------------------
//
// 🔴 这条判据**故意很窄**：只认 `translateError(...)` / `batchItemError(...)` 这两个直呼形态
// （含 `errors.translateError(...)` 这种成员访问）。它不追别名、不做污点传播、不跨模块
// 传播返回值 —— r1→r4 的历史证明"把判据做聪明"只会不断产生新的逃逸面，而真正的保证是
// 上面那条**身份不变**（`code`/`cause` readonly + 原地翻译）。这里是"最直接的复发形态"
// 的廉价报警器，不是无缺口证明。

/** 翻译层的**文案生产器**（返回值是"已翻译文本"）。 */
const TRANSLATION_PRODUCERS = new Set(["translateError", "batchItemError"]);

/** 取调用表达式的被调名（`f()` → `f`；`o.f()` → `f`；其余 → null）。 */
function calledName(expr: ts.Expression): string | null {
	if (ts.isIdentifier(expr)) return expr.text;
	if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
	return null;
}

/** 在**一份源码文本**里找"把翻译产物直接喂给 `new OneDevError`"的形态。 */
function directRebuilds(text: string, fileName = "probe.ts"): string[] {
	const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
	const out: string[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isNewExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "OneDevError"
		) {
			const first = node.arguments?.[0];
			const callee =
				first !== undefined && ts.isCallExpression(first) ? calledName(first.expression) : null;
			if (callee !== null && TRANSLATION_PRODUCERS.has(callee)) {
				const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
				out.push(`${fileName}:${String(line + 1)}`);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return out;
}

/** 读生产扫描域（`src` 目录树，递归，只取 `.ts`）。 */
function srcUnits(): Array<{ rel: string; text: string }> {
	const out: Array<{ rel: string; text: string }> = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".ts")) {
				out.push({
					rel: path.relative(SRC, full).split(path.sep).join("/"),
					text: readFileSync(full, "utf8"),
				});
			}
		}
	};
	walk(SRC);
	return out;
}

describe("tripwire: 翻译产物不得直接喂给 new OneDevError（窄形态检查）", () => {
	it("🔴 src/ 里零命中", () => {
		const offenders = srcUnits()
			.flatMap((u) => directRebuilds(u.text, u.rel))
			.sort();
		expect(
			offenders,
			"这些站点把翻译产物喂给 new OneDevError —— 请改走 translateInPlace（原地翻译，身份不变）"
		).toEqual([]);
	});

	it("判据自身的判别力（正/负样本；负样本就是它**故意**不追的形态）", () => {
		expect(directRebuilds("const e = new OneDevError(translateError(err));")).toEqual([
			"probe.ts:1",
		]);
		expect(directRebuilds("const e = new OneDevError(errors.translateError(err));")).toEqual([
			"probe.ts:1",
		]);
		expect(directRebuilds("const e = new OneDevError(batchItemError(err));")).toEqual([
			"probe.ts:1",
		]);
		// 负样本：这些形态**故意不追**（追它们就是 r1–r4 的老路）——
		expect(
			directRebuilds("const msg = translateError(err);\nconst e = new OneDevError(msg);")
		).toEqual([]);
		expect(directRebuilds("const e = new OneDevError(describeFailure(err));")).toEqual([]);
	});
});
