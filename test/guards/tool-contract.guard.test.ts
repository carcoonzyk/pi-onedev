/**
 * 守卫：`onedev_*` 工具面的**声明契约**（pi-onedev#200 / pi-app-drawer#20 决策 3A、pi-app-drawer#11 全 `deferred`）。
 *
 * 两条正交的判据，都落在运行时事实上：
 *
 * ① **露出面**：`exposure === "deferred"` 必须对**每一个实际注册的工具**成立。判据的域是
 *    「实际注册集合」（`collectToolSurface(dist/index.js)`），与真相源
 *    `EXPECTED_ONEDEV_TOOLS` 双向对账——**不硬编码 4，也不硬编码 5**：在途的
 *    `onedev_migrate`（pi-onedev#195）一旦合入，它要么被自动覆盖，要么当场被这条点名。
 * ② **结构化返回**：`run()` 的每个出口都必须带 `structuredContent`，且与 `content[0].text`
 *    是**同一份事实的两种呈现**（不是两条各自计算的路）。声明了 `outputSchema` 却不填
 *    `structuredContent`，codemode 脚本会静默回落到解析文本——那正是本票要消灭的形态。
 *
 * `outputSchema` 的粒度（决策 3A）：`onedev_frontier` 写**具体字段**；其余工具用
 * **基础信封 + `additionalProperties: true`**（多动作工具的成功载荷按 action 变化，
 * 精确 schema 只能是假的约束）。基础信封同时承载两条非载荷出口：裸文本兜底 `{text}` 与
 * vNext 错误信封 `{status,code,message,hint?}`。
 */
import { describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS } from "../../dist/tool-surface.js";
import { OneDevError } from "../../src/client.js";
import { collectToolSurface } from "../support/tool-surface-snapshot.js";

/** 基础信封的**声明键**（与 `src/errors.ts` 的 `ErrorEnvelope` + 裸文本兜底同源）。 */
const ENVELOPE_KEYS = ["code", "hint", "message", "status", "text"];

/** `onedev_frontier` 的精确字段（`ReadyResult` 的**全部**载荷键，逐字段写进 schema）。 */
const FRONTIER_KEYS = [
	"blockingLinkNames",
	"checked",
	"containersScanned",
	"depth",
	"issues",
	"mapRef",
	"nestedContainers",
	"note",
	"project",
	"readyCount",
];

interface JsonSchema {
	type?: unknown;
	properties?: Record<string, unknown>;
	additionalProperties?: unknown;
	required?: unknown;
}

const surface = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);

function schemaOf(name: string): JsonSchema {
	const entry = surface.tools.find((t) => t.name === name);
	if (entry === undefined) throw new Error(`注册面里没有 ${name}`);
	expect(entry.outputSchema, `${name} 未声明 outputSchema`).not.toBeNull();
	return entry.outputSchema as JsonSchema;
}

function propertyKeys(schema: JsonSchema): string[] {
	return Object.keys(schema.properties ?? {}).sort();
}

describe("guard: 工具露出面 census（全 deferred，域 = 实际注册集合）", () => {
	it("注册面与真相源双向对账（漏注册 / 偷偷多注册都判红）", () => {
		const registered = surface.tools.map((t) => t.name);
		expect(registered.length).toBeGreaterThan(0);
		expect(new Set(registered).size, "注册面里有重名工具").toBe(registered.length);
		expect([...registered].sort()).toEqual([...EXPECTED_ONEDEV_TOOLS].sort());
	});

	it('每一个注册工具都是 exposure:"deferred"（无 break / 无前 N：域即数据）', () => {
		expect(surface.tools.length).toBeGreaterThan(0);
		const notDeferred = surface.tools
			.filter((t) => t.exposure !== "deferred")
			.map((t) => `${t.name}=${t.exposure}`);
		expect(
			notDeferred,
			`以下工具没有走应用抽屉（exposure 必须是 "deferred"）：${notDeferred.join("、")}`
		).toEqual([]);
	});
});

describe("guard: outputSchema 声明（决策 3A 的两档粒度）", () => {
	it("每一个注册工具都声明了顶层 object + additionalProperties:true 的 outputSchema", () => {
		expect(surface.tools.length).toBeGreaterThan(0);
		for (const tool of surface.tools) {
			const schema = schemaOf(tool.name);
			expect(schema.type, `${tool.name} 的 outputSchema 顶层 type 必须是 object`).toBe("object");
			expect(
				schema.additionalProperties,
				`${tool.name} 的 outputSchema 必须允许 additionalProperties（载荷按 action 变化，精确 schema 会是假的约束）`
			).toBe(true);
		}
	});

	it("onedev_frontier 写明**具体字段**：属性集 = ReadyResult 载荷键 ∪ 基础信封键（双向）", () => {
		const keys = propertyKeys(schemaOf("onedev_frontier"));
		const expected = [...FRONTIER_KEYS, ...ENVELOPE_KEYS].sort();
		expect(keys, "onedev_frontier 的 outputSchema 字段集与 ReadyResult 不一致").toEqual(expected);
		for (const key of FRONTIER_KEYS) {
			expect(keys, `onedev_frontier.outputSchema 缺少字段 ${key}`).toContain(key);
		}
	});

	it("其余 9 叶用**同一份**基础信封（逐字段全等 ⇒ 不是各写一套）", () => {
		const others = surface.tools.filter((t) => t.name !== "onedev_frontier").map((t) => t.name);
		expect(others.length, "除 onedev_frontier 之外必须还有工具（否则本条退化成空集恒真）").toBe(9);
		const base = JSON.stringify(schemaOf(others[0] ?? ""));
		for (const name of others) {
			expect(propertyKeys(schemaOf(name)), `${name} 的基础信封键集`).toEqual(ENVELOPE_KEYS);
			expect(JSON.stringify(schemaOf(name)), `${name} 的信封与其它工具不同一套`).toBe(base);
		}
		// 信封的两条非载荷出口都在声明里：裸文本兜底 + vNext 错误信封（status/code/message/hint）。
		for (const key of ENVELOPE_KEYS) {
			expect(propertyKeys(schemaOf(others[0] ?? ""))).toContain(key);
		}
	});
});

// ---------------------------------------------------------------------------
// run() 的结构化出口：一个载荷，两种呈现（不是两条各自计算的路）
// ---------------------------------------------------------------------------

interface TextResult {
	content: Array<{ type: string; text: string }>;
	details: unknown;
	structuredContent?: unknown;
}

const runtimeUrl = new URL("../../src/tool-runtime.js", import.meta.url).href;
const { run } = (await import(runtimeUrl)) as {
	run: (fn: () => Promise<string>) => Promise<TextResult>;
};

function textOf(result: TextResult): string {
	const first = result.content[0];
	if (first === undefined) throw new Error("结果缺少 content[0]");
	return first.text;
}

describe("guard: run() 统一填 structuredContent（决策 3A）", () => {
	it("成功载荷是对象：structuredContent 逐值相等，且与 text 是同一份事实的两种呈现", async () => {
		const payload = { readyCount: 0, issues: [], project: "demo" };
		const result = await run(async () => JSON.stringify(payload, null, 2));
		expect(result.structuredContent).toEqual(payload);
		expect(JSON.stringify(result.structuredContent, null, 2)).toBe(textOf(result));
	});

	it("🔴 失败（throw）也必须带 structuredContent：形状 = vNext 错误信封", async () => {
		const error = new OneDevError("目标态被服务端拒绝", 406, true, {
			code: "STATE_TRANSITION",
			hint: "候选状态名：Open、Closed",
		});
		const result = await run(async () => {
			throw error;
		});
		expect(result.structuredContent).toEqual(JSON.parse(textOf(result)));
		expect(result.structuredContent).toEqual({
			status: "error",
			code: "STATE_TRANSITION",
			message: "目标态被服务端拒绝",
			hint: "候选状态名：Open、Closed",
		});
	});

	it("裸文本（非 JSON）与数组载荷统一装进基础信封的 text 键，原文不丢", async () => {
		const prose = await run(async () => "error: action=add requires content");
		expect(prose.structuredContent).toEqual({ text: "error: action=add requires content" });
		const array = await run(async () => JSON.stringify([1, 2]));
		expect(array.structuredContent).toEqual({ text: "[1,2]" });
	});

	it("每个出口都是对象（#28：顶层禁裸 anyOf/oneOf ⇒ 信封永远是 object）", async () => {
		const results = [
			await run(async () => JSON.stringify({ a: 1 })),
			await run(async () => "prose"),
			await run(async () => {
				throw new OneDevError("boom");
			}),
		];
		for (const [i, result] of results.entries()) {
			const structured = result.structuredContent;
			expect(
				typeof structured === "object" && structured !== null && !Array.isArray(structured),
				`出口 ${i} 的 structuredContent 不是对象：${JSON.stringify(structured)}`
			).toBe(true);
			expect(textOf(result).length, `出口 ${i} 的 content[0].text 为空`).toBeGreaterThan(0);
		}
	});
});
