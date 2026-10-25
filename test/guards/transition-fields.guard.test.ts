/**
 * 守卫：`close` / `reopen` 透传状态流转 `fields`（pi-onedev#69）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫
 * ---------------------------------------------------------------------------
 * OneDev 工作流可给状态流转配 `promptFields`（如 `Resolution`）。缺字段时服务端**直接
 * 拒绝事务**，而旧实现只发 `{state, comment}`、`fields` 恒为 `{}` ⇒ agent 关单被硬拦，
 * 且错误信息里读不出"缺哪个字段"，只能盲试。**能力存在的判据是字段真的到了 HTTP 体**，
 * 不是"函数签名多了一个参数"：因此断言落在 mock 收到的 `POST .../state-transitions`
 * 请求体与错误信封的字段名提取上，并逐轴配能编译的变异。
 *
 * 验收轴（#69）：
 *   A. `fields` 逐字到达请求体（close / reopen 两条），且缺省时体里仍是 `{}`（负控：
 *      证明它不是"恒发同一份"）
 *   B. 强约束场景走完整闭环：先被 400 拒绝并**点名缺字段**，补齐后同一流转成功
 *   C. 判据不臆造：没有必填语义词的文案 ⇒ 不提取、不改写成 promptFields 提示
 *      （自定义状态名 406 的诊断方向不能被抢走）
 */
import { describe, expect, it } from "vitest";

import { extractPromptFields, isPromptFieldRejection } from "../../dist/issues/prompt-fields.js";
import {
	type FakeIssue,
	type FakeIssueServer,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const REF = `${PROJECT}#10`;

interface ToolDef {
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
	const def = defs.find((d) => d.name === "onedev_issue") as ToolDef | undefined;
	if (!def) throw new Error("onedev_issue not registered");
	return def;
}

function world(): { issues: FakeIssue[] } {
	return {
		issues: [{ id: 1001, number: 10, title: "ticket", state: "Open", projectPath: PROJECT }],
	};
}

async function withServer<T>(
	opts: {
		requireTransitionFields?: string[];
		transitionFailure?: { status: number; body: string };
	},
	fn: (tool: ToolDef, srv: FakeIssueServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeIssueServer({ ...world(), ...opts });
	const saved = { server: process.env.PI_ONEDEV_SERVER, token: process.env.PI_ONEDEV_TOKEN };
	process.env.PI_ONEDEV_SERVER = srv.base;
	process.env.PI_ONEDEV_TOKEN = "fixture-token-0123456789";
	try {
		return await fn(loadIssueTool(), srv);
	} finally {
		await srv.stop();
		if (saved.server === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
		else process.env.PI_ONEDEV_SERVER = saved.server;
		if (saved.token === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
		else process.env.PI_ONEDEV_TOKEN = saved.token;
	}
}

async function call(
	tool: ToolDef,
	params: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const res = await tool.execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

/** close 的批量聚合里取第一个结果元素。 */
function firstResult(payload: Record<string, unknown>): Record<string, unknown> {
	const results = payload.results as Record<string, unknown>[];
	expect(Array.isArray(results)).toBe(true);
	return results[0];
}

// ---------------------------------------------------------------------------
// 轴 A：fields 逐字到达请求体
// ---------------------------------------------------------------------------

describe("guard: close/reopen 透传 fields（pi-onedev#69 轴A）", () => {
	it("轴A · close 带 fields ⇒ POST 体里 fields **逐字相等**，state 为终态", async () => {
		await withServer({}, async (tool, srv) => {
			const payload = await call(tool, {
				action: "close",
				refs: [REF],
				comment: "done",
				fields: { Resolution: "Fixed", "Target Version": "1.2.0" },
			});
			expect(payload.failed).toBe(0);
			expect(srv.transitions).toHaveLength(1);
			expect(srv.transitions[0].body).toEqual({
				state: "Closed",
				fields: { Resolution: "Fixed", "Target Version": "1.2.0" },
				comment: "done",
			});
			expect(firstResult(payload).toState).toBe("Closed");
		});
	});

	it("轴A·负控 · 不给 fields 时请求体里的 fields 仍是空对象（证明不是恒发同一份）", async () => {
		await withServer({}, async (tool, srv) => {
			await call(tool, { action: "close", refs: [REF] });
			expect(srv.transitions[0].body.fields).toEqual({});
		});
	});

	it("轴A · reopen 带 fields ⇒ 同一份字段到达请求体，目标态为 Open", async () => {
		await withServer({}, async (tool, srv) => {
			srv.issues[0].state = "Closed";
			const payload = await call(tool, {
				action: "reopen",
				ref: REF,
				fields: { Resolution: "Reopened" },
			});
			expect(payload.toState).toBe("Open");
			expect(srv.transitions[0].body).toEqual({
				state: "Open",
				fields: { Resolution: "Reopened" },
			});
		});
	});

	it("轴A · fields 非对象（数组）⇒ VALIDATION 且零 HTTP（前置校验）", async () => {
		await withServer({}, async (tool, srv) => {
			srv.reset();
			const payload = await call(tool, {
				action: "close",
				refs: [REF],
				fields: ["Resolution"],
			});
			const item = firstResult(payload);
			expect(String(item.code)).toBe("VALIDATION");
			expect(String(item.message)).toContain("fields");
			expect(srv.requests).toEqual([]);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 B：promptFields 强约束闭环
// ---------------------------------------------------------------------------

describe("guard: promptFields 强约束闭环（pi-onedev#69 轴B）", () => {
	it("轴B · 先被 400 拒绝并**点名缺字段**，补齐 fields 后同一流转成功", async () => {
		await withServer({ requireTransitionFields: ["Resolution"] }, async (tool, srv) => {
			const rejected = await call(tool, { action: "close", refs: [REF] });
			const item = firstResult(rejected);
			expect(String(item.code)).toBe("STATE_TRANSITION");
			expect(String(item.message)).toContain("Resolution");
			expect(String(item.message)).toContain("promptFields");
			// 状态没被改动（拒绝是真拒绝）
			expect(srv.issues[0].state).toBe("Open");

			const accepted = await call(tool, {
				action: "close",
				refs: [REF],
				fields: { Resolution: "Fixed" },
			});
			expect(accepted.failed).toBe(0);
			expect(srv.transitions).toHaveLength(1);
			expect(srv.transitions[0].body.fields).toEqual({ Resolution: "Fixed" });
			expect(srv.issues[0].state).toBe("Closed");
		});
	});

	it("轴B·负控 · 空值字段不被服务端当成已填（仍拒绝，提示仍点名）", async () => {
		await withServer({ requireTransitionFields: ["Resolution"] }, async (tool) => {
			const payload = await call(tool, {
				action: "close",
				refs: [REF],
				fields: { Resolution: "" },
			});
			expect(String(firstResult(payload).code)).toBe("STATE_TRANSITION");
			expect(String(firstResult(payload).message)).toContain("Resolution");
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 C：判据不臆造（提取器的正负控）
// ---------------------------------------------------------------------------

describe("guard: 缺字段提取器不臆造（pi-onedev#69 轴C）", () => {
	it("轴C · 英文/中文必填文案都能点名字段", () => {
		expect(extractPromptFields('Field "Resolution" is required for this transition')).toEqual([
			"Resolution",
		]);
		expect(extractPromptFields('字段"解决版本"必填')).toEqual(["解决版本"]);
		expect(extractPromptFields('"Target Version" must not be empty')).toEqual(["Target Version"]);
	});

	it("轴C·负控 · 没有必填语义词的文案 ⇒ 返回空数组（不改写、不编造）", () => {
		const customState = "HTTP 406: No applicable manual transition spec";
		expect(isPromptFieldRejection(customState)).toBe(false);
		expect(extractPromptFields(customState)).toEqual([]);
		expect(extractPromptFields("HTTP 404: issue not found")).toEqual([]);
	});

	it("轴C · 没给字段名时不编造：文案里没有引号候选 ⇒ 空数组", () => {
		expect(extractPromptFields("a prompt field is required")).toEqual([]);
	});
});
