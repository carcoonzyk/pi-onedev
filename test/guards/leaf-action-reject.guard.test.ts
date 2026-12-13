/**
 * 守卫：**多动作叶的运行期 action 兜底**（pi-onedev#214 返工 B4 P2-1）。
 *
 * ---------------------------------------------------------------------------
 * 为什么另有这条守卫
 * ---------------------------------------------------------------------------
 * `#214` 把 `onedev_act` 拆成 8 叶之后，`onedev_plan` / `onedev_meta` 里各有一段
 *
 *     if (!(PLAN_ACTIONS).includes(params.action)) throw OneDevError(..., {code:"VALIDATION"})
 *
 * 的**零 HTTP 兜底**（注释原话："判据在 makeClient **之前**：被拒的调用一个请求都不发"）。
 * 拆出前，这条面由 `issue-domain-merge.guard` 轴3 的 `onedev_act` 用例覆盖；拆出后旧工具
 * 删除，那段断言随之消失 ⇒ 两处兜底成了**无测试带**（reviewer B4 §6 P2-1）。
 *
 * 本文件把这条面重新钉住，判据三件（缺一即假绿）：
 *  1. **零上游请求**（`srv.requests` 为空）——"函数没走 HTTP 分支"的推断不算，服务端事实才算；
 *  2. **信封点名合法 action**——`VALIDATION` 信封里按 `PLAN_ACTIONS`/`META_ACTIONS` 的**枚举顺序**
 *     逐项出现，且**不带** `hint`；后者把"未知 action 兜底"与"schema 已声明但派发未接线"
 *     那条插件缺陷兜底（带 `hint`）区分开 —— 两条都发 VALIDATION，只有前者是本票契约；
 *  3. **负控**：合法 action 不被兜底误杀（一个过宽的守卫会让轴1 全绿而实际全瘫）。
 *
 * ---------------------------------------------------------------------------
 * 判据域
 * ---------------------------------------------------------------------------
 * 域 = 本票迁入的**多动作叶**（`onedev_plan` 4 槽 / `onedev_meta` 2 槽，即 `#204` 的
 * 24 槽里带 `action` 开关的两叶）。单动作叶（pull / build / attach / frontier）没有
 * `action` 开关，域外；`onedev_issue` / `onedev_comment` 的同名兜底是**存量形态**
 * （issue 走 `default: unknown action`、comment 落到 list），不在本票写集，另票治理，
 * 故不在此文件里用放宽的判据"凑全域"（`#209` §3：判据域只收本票事实）。
 *
 * ---------------------------------------------------------------------------
 * 穿透注册面：真 dist → 真 execute（**绕过宿主 schema 校验**）
 * ---------------------------------------------------------------------------
 * 宿主会先用注册面 schema 拦掉未知 action，所以正常路径上这段兜底不可达 —— 正因如此它
 * 需要一条**直调 execute** 的用例，否则删掉这段代码永远不会红。这也是本文件故意不经过
 * `validateParameters` 的原因。
 */
import { describe, expect, it } from "vitest";

import { installBusinessEnv } from "../support/business-runtime-fixture.js";
import { type FakeActServer, startFakeActServer } from "../support/fake-act-server.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

interface ToolDef {
	name?: string;
	parameters?: { properties?: Record<string, unknown> };
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

const defs: ToolDef[] = [];
(register as (api: unknown) => void)({
	on() {},
	registerTool(def: ToolDef) {
		defs.push(def);
	},
	registerCommand() {},
	async notify() {},
});

function tool(name: string): ToolDef {
	const def = defs.find((d) => d.name === name);
	if (!def) throw new Error(`${name} 未注册（注册面坏了）`);
	return def;
}

/** typebox `StringEnum` → `{anyOf:[{const}]}`：精确枚举常量（与 tool-face-split 同一读法）。 */
function enumConsts(param: unknown): unknown[] {
	const anyOf = (param as { anyOf?: { const?: unknown }[] } | undefined)?.anyOf ?? [];
	return anyOf.map((o) => o.const);
}

function legalActions(name: string): string[] {
	const action = tool(name).parameters?.properties?.action;
	const consts = enumConsts(action);
	if (consts.length === 0) throw new Error(`${name} 没有 action 枚举（不再多动作叶？）`);
	return consts.map((c) => String(c));
}

/**
 * 本票迁入的多动作叶。**手写**是刻意的：它证明"今天该被兜底的是这两叶、且是这几个 action"，
 * 而不是让 schema 自己给自己判绿（枚举漂移必须在这里先红）。
 */
const LEAVES = [
	{ tool: "onedev_plan", actions: ["iterations", "projects", "worklog", "audit"] },
	{ tool: "onedev_meta", actions: ["context", "schema"] },
] as const;

interface Envelope {
	status?: string;
	code?: string;
	message?: string;
	hint?: string;
}

/** 直调 `execute`（不经宿主 schema 校验），把返回的 text 当信封解析。 */
async function callRaw(
	name: string,
	params: Record<string, unknown>
): Promise<{
	envelope: Envelope;
	text: string;
}> {
	const res = await tool(name).execute("t", params);
	const text = res.content[0].text;
	try {
		return { envelope: JSON.parse(text) as Envelope, text };
	} catch {
		throw new Error(`${name} 的返回不是结构化信封（裸字符串）：${text}`);
	}
}

async function withActServer<T>(
	opts: Parameters<typeof startFakeActServer>[0],
	fn: (srv: FakeActServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeActServer(opts);
	installBusinessEnv({ server: srv.base });
	try {
		return await fn(srv);
	} finally {
		await srv.stop();
	}
}

const ISSUES = [{ id: 1, number: 1, title: "t", state: "Open", projectPath: "demo/proj" }];

/**
 * 每个叶的探针：一个明显不存在的名字 + 一个**兄弟叶合法**的 action（硬切后不得被静默收下）。
 * 兄弟探针逐个计算，不写死顺序之外的名字。
 */
function probesFor(actions: string[]): string[] {
	const sibling = ["pull", "builds", "attachment", "context", "schema", "iterations", "audit"].find(
		(a) => !actions.includes(a)
	);
	if (sibling === undefined) throw new Error("找不到兄弟叶 action 探针（枚举域变了）");
	return ["definitely-not-an-action", sibling];
}

describe("轴1 · 未知 action ⇒ 结构化 VALIDATION 信封 + 零上游请求", () => {
	for (const leaf of LEAVES) {
		it(`${leaf.tool}：action 枚举逐位等于契约（${leaf.actions.join(" | ")}）`, () => {
			expect(legalActions(leaf.tool)).toEqual([...leaf.actions]);
		});

		it(`${leaf.tool}：未知 action 被拒，信封点名合法 action、无接线缺陷 hint、服务端零请求`, async () => {
			await withActServer({ issues: ISSUES }, async (srv) => {
				for (const probe of probesFor([...leaf.actions])) {
					const { envelope } = await callRaw(leaf.tool, { action: probe });
					expect(envelope.status, `probe=${probe}`).toBe("error");
					expect(envelope.code, `probe=${probe}`).toBe("VALIDATION");
					const message = envelope.message ?? "";
					expect(message, `probe=${probe} 的信封没点名被拒的值`).toContain(probe);
					// 枚举顺序即契约：逐个出现且**下标递增**（不是"含有即可"）。
					const indices = leaf.actions.map((a) => message.indexOf(a));
					expect(indices, `probe=${probe} 的信封没点名全部合法 action：${message}`).toEqual(
						[...indices].sort((x, y) => x - y)
					);
					expect(
						indices.every((i) => i >= 0),
						`probe=${probe} 的信封漏了合法 action：${message}`
					).toBe(true);
					// 与"schema 已声明但派发未接线"那条插件缺陷兜底区分：后者必带 hint。
					expect(envelope.hint, `probe=${probe} 落到了插件缺陷分支而不是未知 action 分支`).toBe(
						undefined
					);
				}
				expect(srv.requests, "被拒的调用发出过上游请求").toEqual([]);
			});
		});
	}
});

describe("轴2 · 判据在 makeClient 之前：上游不可达时结论仍是 VALIDATION（不是传输/配置错）", () => {
	for (const leaf of LEAVES) {
		it(`${leaf.tool}：server 指向死端口，未知 action 依旧 VALIDATION`, async () => {
			// 死端口：任何真发出去的请求都会变成传输失败。兜底在 makeClient 之前 ⇒ 看不见它。
			installBusinessEnv({ server: "http://127.0.0.1:1" });
			const { envelope } = await callRaw(leaf.tool, { action: "definitely-not-an-action" });
			expect(envelope.code).toBe("VALIDATION");
			expect(envelope.message ?? "").not.toContain("pi-onedev error:");
		});
	}
});

describe("轴3 · 负控：合法 action 不被兜底误杀（过宽的守卫会在这里红）", () => {
	it("onedev_plan action=projects 真的读上游并回列表", async () => {
		await withActServer({ issues: ISSUES }, async (srv) => {
			const res = await tool("onedev_plan").execute("t", { action: "projects", limit: 3 });
			// projects 的信封就是**裸数组**（listProjects 的投影），不是 {projects:[...]}。
			const payload = JSON.parse(res.content[0].text) as unknown;
			expect(Array.isArray(payload)).toBe(true);
			expect((payload as unknown[]).length).toBeGreaterThan(0);
			expect(srv.requests.some((r) => r.path === "/~api/projects")).toBe(true);
		});
	});

	it("onedev_meta action=context contextAction=whoami 真的读上游并回身份", async () => {
		await withActServer({ issues: ISSUES }, async (srv) => {
			const res = await tool("onedev_meta").execute("t", {
				action: "context",
				contextAction: "whoami",
			});
			const payload = JSON.parse(res.content[0].text) as Record<string, unknown>;
			expect(payload.status).toBeUndefined();
			expect(payload.user).toBeDefined();
			expect(srv.requests.length).toBeGreaterThan(0);
		});
	});
});
