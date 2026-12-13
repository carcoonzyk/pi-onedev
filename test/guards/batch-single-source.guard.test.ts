/**
 * 守卫：`onedev_issue` 三条批量路径的**单一事实源**（pi-onedev#218 / 决策 #13558 §6）。
 *
 * ---------------------------------------------------------------------------
 * 病史与判据取向
 * ---------------------------------------------------------------------------
 * `src/codemode.ts` 曾自称「Tier-3 沙箱编排 / 高阶 SDK」，承诺沙箱里 `onedev.decompose(...)`
 * 一键编排；实装里它 **0 生产调用方**，而 `onedev_issue` 自带一套并行实现（create 的子票
 * 循环 / get_sub_issues 的树 / close 的批量接线）。两套实现只有一套可达 —— 这正是本票要
 * 消灭的形态。合并方向由**能力**决定（不是名字）：强实现在 issue 侧（真递归 + 节点预算 +
 * 环计数），弱实现在 codemode 侧，于是保留强实现、`codemode` 降级为**内部入口**，
 * issue 三条路径改为调用它。
 *
 * 断言分两层，缺一不可：
 *   1. **结构**（AST census）：谁调用谁、谁不再被调用、重复实现的入参是否被连根删掉。
 *      行为等价的合并**不会被行为用例抓到**——两条路径本来就同结果，所以这一层是唯一
 *      能钉住"真的只剩一套"的判据。
 *   2. **行为**（真工具面 + 假上游）：三条批量能力的输出与"今日"逐项等价，外加合并后
 *      **新增**的一条能力——单条子票失败不再静默（`failures[]` 错误信封）。
 *
 * 变异自证（可编译破坏 → 精确红 → 原子还原）见 `context.md`：M-1 把 close 分支改回直调
 * `closeIssue`（结构红）、M-2 让 `getTree` 退回单跳（行为红在层数）、M-3 删 decompose 的
 * Spec 1 落边（行为红在 links）、M-4 在 issue-create 复活子票循环（结构红）、M-5 让
 * closeBatch 丢掉显式候选集（406 红）。
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { getTree } from "../../src/codemode.js";
import { makeClient } from "../../src/tool-runtime.js";
import { installBusinessEnv } from "../support/business-runtime-fixture.js";
import {
	type FakeIssue,
	type FakeIssueServer,
	type FakeIssueServerOptions,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";
import type { EvalLink } from "../support/issue-query-eval.js";
import { moduleSpecifiers } from "../support/module-specifiers.js";
import {
	identifierCallSites,
	identifierMentions,
	repoRel,
	tsFilesUnder,
} from "../support/source-census.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const ROOT = path.resolve(import.meta.dirname, "../..");
const PROJECT = "demo/proj";

interface ToolDef {
	name: string;
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

function loadIssueTool(): ToolDef {
	const defs: ToolDef[] = [];
	(register as (api: unknown) => void)({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	});
	const def = defs.find((d) => d.name === "onedev_issue");
	if (!def) throw new Error("onedev_issue not registered");
	return def;
}

/** 在假上游上跑一段工具调用（配置面走临时文件，绝不吃宿主配置）。 */
async function withServer<T>(
	world: { issues: FakeIssue[]; links?: EvalLink[] } & Partial<FakeIssueServerOptions>,
	fn: (tool: ToolDef, srv: FakeIssueServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeIssueServer(world);
	installBusinessEnv({ server: srv.base });
	try {
		return await fn(loadIssueTool(), srv);
	} finally {
		await srv.stop();
	}
}

async function call(
	tool: ToolDef,
	params: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const res = await tool.execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

const issue = (id: number, number: number, title: string, state = "Open"): FakeIssue => ({
	id,
	number,
	title,
	state,
	projectPath: PROJECT,
});

/** 父票 #10(id 1001) ─┬─ #11(1002) ── #13(1004) */
function treeWorld(): { issues: FakeIssue[]; links: EvalLink[] } {
	return {
		issues: [
			issue(1001, 10, "root"),
			issue(1002, 11, "l1-a"),
			issue(1003, 12, "l1-b"),
			issue(1004, 13, "l2-a"),
		],
		links: [
			{ id: 1, sourceId: 1001, targetId: 1002, specId: 1 },
			{ id: 2, sourceId: 1001, targetId: 1003, specId: 1 },
			{ id: 3, sourceId: 1002, targetId: 1004, specId: 1 },
		],
	};
}

// ---------------------------------------------------------------------------
// 层 1：结构判据（AST；行为等价的合并只能由这一层钉住）
// ---------------------------------------------------------------------------

function srcFiles(): Array<{ rel: string; text: string }> {
	return tsFilesUnder(path.join(ROOT, "src")).map((f) => ({
		rel: repoRel(ROOT, f.rel),
		text: f.text,
	}));
}

describe("guard: 批量路径只有一个实现（结构 census）", () => {
	const files = srcFiles();
	const issueTs = files.filter((f) => f.rel === "src/tools/issue.ts");
	const createTs = files.filter((f) => f.rel === "src/tools/issue-create.ts");

	it("三个批量入口各只有**一处**调用：getTree/closeBatch 在 issue.ts，decompose 在建档流程", () => {
		expect(issueTs).toHaveLength(1);
		expect(createTs).toHaveLength(1);
		expect(
			moduleSpecifiers(issueTs[0].text).has("../codemode.js"),
			"issue.ts 没有 import 内部批量模块"
		).toBe(true);
		// get(get_sub_issues) 与 close.refs 直接调；create.subIssues 在建档流程里调（同一模块）。
		for (const fn of ["getTree", "closeBatch"]) {
			expect(identifierCallSites(issueTs, [fn]).length, `issue.ts 没有调用 ${fn}(…)`).toBe(1);
		}
		expect(
			identifierCallSites(createTs, ["decompose"]).length,
			"建档流程没有调用 decompose(…)"
		).toBe(1);
	});

	it("issue.ts 不再直接调用 closeIssue（close 的唯一批量实现 = closeBatch→closeIssue）", () => {
		expect(identifierCallSites(issueTs, ["closeIssue"])).toEqual([]);
		expect(identifierCallSites(issueTs, ["createIssue"])).toEqual([]);
	});

	it("建档流程里没有第二条派生循环：旧累加器 0 次、createIssue/addLink 各 1 次（只建父票）", () => {
		expect(createTs).toHaveLength(1);
		// 旧循环的累加器（`generatedSubs`）随实现搬走后不得复活。
		expect(identifierMentions(createTs, "generatedSubs").map((h) => h.line)).toEqual([]);
		// 建父票 1 次 + 直挂父票 1 条边；多出来就是第二条派生路径复活了。
		expect(identifierCallSites(createTs, ["createIssue"]).length).toBe(1);
		expect(identifierCallSites(createTs, ["addLink"]).length).toBe(1);
	});

	it("三函数不进任何声明面（golden 快照 + 工具面单一事实源里都没有它们）", () => {
		const golden = JSON.parse(
			readFileSync(path.join(ROOT, "test/support/tool-surface-golden.json"), "utf8")
		) as unknown;
		const strings: string[] = [];
		const walk = (v: unknown): void => {
			if (typeof v === "string") strings.push(v);
			else if (Array.isArray(v)) v.forEach(walk);
			else if (v !== null && typeof v === "object")
				for (const [k, val] of Object.entries(v)) {
					strings.push(k);
					walk(val);
				}
		};
		walk(golden);
		for (const fn of ["decompose", "getTree", "closeBatch"]) {
			expect(
				strings.some((s) => s.includes(fn)),
				`声明面泄漏了 ${fn}`
			).toBe(false);
		}
	});

	it("index.ts 头注改口：没有「Tier-3 沙箱编排」承诺，写明「内部模块」（DoD 逐字要求）", () => {
		const index = files.find((f) => f.rel === "src/index.ts");
		if (index === undefined) throw new Error("src/index.ts 不在扫描域");
		expect(index.text.includes("Tier-3 沙箱编排")).toBe(false);
		expect(index.text.includes("内部模块")).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// 层 2：行为等价（真工具面 + 假上游）
// ---------------------------------------------------------------------------

describe("guard: create.subIssues 经内部批量模块（#218 对照表 ①②）", () => {
	it("逐条派生并挂成 Spec 1；信封与改前同形（无 failures 键）", async () => {
		await withServer({ issues: [issue(1001, 10, "root")] }, async (tool, srv) => {
			const payload = await call(tool, {
				action: "create",
				project: PROJECT,
				title: "parent",
				subIssues: [{ title: "s1" }, { title: "s2" }],
			});
			expect(payload.project).toBe(PROJECT);
			expect(payload.parentLinked).toBe(false);
			const subs = payload.subIssues as Array<{ ref: string; title: string }>;
			expect(subs.map((s) => s.title)).toEqual(["s1", "s2"]);
			expect(subs.map((s) => s.ref)).toEqual([`${PROJECT}#12`, `${PROJECT}#13`]);
			// 服务端事实：两条 Spec 1 边，源 = 新建父票。
			const parentId = Number(payload.id);
			expect(srv.links.map((l) => [l.sourceId, l.targetId, l.specId])).toEqual([
				[parentId, Number(payload.id) + 1, 1],
				[parentId, Number(payload.id) + 2, 1],
			]);
			// 成功路径不得凭空多出错误信封键。
			expect(Object.hasOwn(payload, "failures")).toBe(false);
		});
	});

	it("单条子票失败 ⇒ 父票仍在、成功条目保留、失败条目进 failures[]（不再只剩 stderr）", async () => {
		await withServer(
			{ issues: [issue(1001, 10, "root")], failCreateForTitles: ["s2"] },
			async (tool) => {
				const payload = await call(tool, {
					action: "create",
					project: PROJECT,
					title: "parent",
					subIssues: [{ title: "s1" }, { title: "s2" }],
				});
				expect((payload.subIssues as unknown[]).length).toBe(1);
				const failures = payload.failures as Array<Record<string, unknown>>;
				expect(failures).toHaveLength(1);
				expect(failures[0].title).toBe("s2");
				expect(String(failures[0].code)).toMatch(/^[A-Z_]+$/);
				expect(String(failures[0].message).length).toBeGreaterThan(0);
			}
		);
	});
});

describe("guard: get(get_sub_issues) 与 getTree 是同一份输出（#218 对照表 ③）", () => {
	it('depth="all" 三层夹具：工具信封 === getTree(同参数) 逐键相等', async () => {
		const world = treeWorld();
		const srv = await startFakeIssueServer(world);
		installBusinessEnv({ server: srv.base });
		const cli = await makeClient(undefined);
		try {
			const payload = await call(loadIssueTool(), {
				action: "get",
				method: "get_sub_issues",
				ref: `${PROJECT}#10`,
				depth: "all",
			});
			expect(payload.returned).toBe(3);
			expect(payload.maxDepthReached).toBe(2);
			expect(payload.depth).toBe("all");
			const direct = JSON.parse(await getTree(cli, `${PROJECT}#10`, { depth: "all" })) as unknown;
			expect(direct).toEqual(payload);
		} finally {
			(cli as unknown as { close(): void }).close();
			await srv.stop();
		}
	});

	it("负控：把树削成单跳（旧 getTree 形态）⇒ 层数断言必须点名爆红", async () => {
		await withServer(treeWorld(), async (tool) => {
			const payload = await call(tool, {
				action: "get",
				method: "get_sub_issues",
				ref: `${PROJECT}#10`,
				depth: "all",
			});
			const shallow = (payload.subIssues as Array<Record<string, unknown>>).map((n) => ({
				ref: n.ref,
			}));
			const levels = (nodes: Array<Record<string, unknown>>): number => {
				let depth = 0;
				let cur = nodes;
				while (cur.length > 0) {
					depth += 1;
					cur = cur.flatMap((n) => (n.children as Array<Record<string, unknown>>) ?? []);
				}
				return depth;
			};
			expect(levels(payload.subIssues as Array<Record<string, unknown>>)).toBe(2);
			expect(levels(shallow)).toBe(1);
		});
	});
});

describe("guard: close.refs 经 closeBatch（#218 对照表 ④）", () => {
	it("批量关单：成功的成功、失败的失败，聚合 {total,succeeded,failed} 精确", async () => {
		await withServer({ issues: [issue(1001, 10, "a"), issue(1002, 11, "b")] }, async (tool) => {
			const payload = await call(tool, {
				action: "close",
				refs: [`${PROJECT}#10`, `${PROJECT}#404`],
				comment: "done",
			});
			expect([payload.total, payload.succeeded, payload.failed]).toEqual([2, 1, 1]);
			const results = payload.results as Array<Record<string, unknown>>;
			expect(results[0].state).toBe("Closed");
			expect(results[1].ref).toBe(`${PROJECT}#404`);
			expect(String(results[1].code).length).toBeGreaterThan(0);
		});
	});

	it("closeBatch 显式候选集逐字采用（406 hint 不掺 stock 四态）", async () => {
		const world: { issues: FakeIssue[]; links?: EvalLink[] } = { issues: [issue(1001, 10, "a")] };
		const srv = await startFakeIssueServer(world);
		installBusinessEnv({ server: srv.base });
		const cli = await makeClient(undefined);
		try {
			srv.setTransitionFailure({ status: 406, body: "No applicable manual transition spec" });
			const { closeBatch } = await import("../../src/codemode.js");
			const res = await closeBatch(cli, [`${PROJECT}#10`], {
				stateCandidates: ["Zeta", "Omega"],
			});
			expect(res.failed).toBe(1);
			const item = res.results[0] as { message?: string };
			expect(String(item.message)).toContain("Zeta、Omega");
			expect(String(item.message)).not.toContain("Released");
		} finally {
			(cli as unknown as { close(): void }).close();
			await srv.stop();
		}
	});
});
