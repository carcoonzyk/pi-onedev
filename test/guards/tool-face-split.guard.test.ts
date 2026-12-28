/**
 * 守卫：**五面拆出**的落地形态（pi-onedev#214；判据来源 `#204` resolution 13558 §3/§4）。
 *
 * ---------------------------------------------------------------------------
 * 本票要的终态（票面 DoD 逐条 → 断言）
 * ---------------------------------------------------------------------------
 * 1. **act 余 9 槽拆 5 叶**：pull / build / plan / meta / attach 各就各位，24 槽总数不变；
 * 2. **`onedev_act` 此名硬切消失（不留 alias），旧名调用 ⇒ 明确错误**：注册面/真相源/抽屉
 *    清单三处一致地不存在 —— 宿主对未注册工具的调用是硬错误，不可能是静默 no-op；
 * 3. **8 叶全部注册，`EXPECTED_ONEDEV_TOOLS` 与 `tool-surface-map.ts` 一致**：名单由
 *    `LEAF_TOOL_NAMES` **派生**（结构上成立），这里再把"注册面 == 派生值 == 叶序"钉成运行时事实；
 * 4. **各叶自带 `outputSchema` + `exposure:"deferred"`；顶层工具数不变（全 deferred）**：
 *    `exposure === "deferred"` 的计数必须 = 工具总数（顶层 direct 数 = 0，与拆前一致）。
 *
 * ---------------------------------------------------------------------------
 * 为什么另起一条守卫，而不是塞进 tool-contract / tool-surface-map
 * ---------------------------------------------------------------------------
 * 那两条守的是**各自的不变量**（全 deferred + 结构化返回 / 24 槽 ⇄ golden 双向）。
 * 本票的"拆面"是**一次性的形态迁移**：叶名、槽归属的**事实坐标**、单动作叶的形态
 * （无 action 开关）、旧名的缺席，这四件事只在这次迁移里同时成立，混进那两条会让它们的
 * 判据域变宽（`#209` §3：机器守键集与形态，语义归 reviewer）。
 */
import { describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS, diffToolSurface } from "../../dist/tool-surface.js";
import { LEAF_TOOL_NAMES, SLOT_TO_LEAF, TOOL_SURFACE_LEAVES } from "../../src/tool-surface-map.js";
import { collectToolSurface } from "../support/tool-surface-snapshot.js";

const surface = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
const registered = surface.tools.map((t) => t.name);
const leafNames = TOOL_SURFACE_LEAVES.map((leaf) => LEAF_TOOL_NAMES[leaf]);

/** 工具 schema 的 properties（拿不到即 fail-closed：夹具/注册面坏了要立刻现形）。 */
function propsOf(name: string): Record<string, unknown> {
	const entry = surface.tools.find((t) => t.name === name);
	if (entry === undefined) throw new Error(`注册面里没有 ${name}`);
	const properties = (entry.parameters as { properties?: unknown }).properties;
	if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
		throw new Error(`${name} 的 parameters.properties 不是对象（schema 形状变了）`);
	}
	return properties as Record<string, unknown>;
}

/** typebox `StringEnum` → `{anyOf:[{const}]}`：精确枚举常量（与 issue-domain-merge 同一读法）。 */
function enumConsts(param: unknown): unknown[] {
	const anyOf = (param as { anyOf?: { const?: unknown }[] } | undefined)?.anyOf ?? [];
	return anyOf.map((o) => o.const);
}

describe("10 叶注册面：注册序 == 叶序 == 真相源（三处同源）", () => {
	it("注册面 10 个工具，逐位等于 LEAF_TOOL_NAMES 的叶序（顺序即契约）", () => {
		expect(registered).toEqual(leafNames);
		expect(registered).toHaveLength(10);
		expect(new Set(registered).size).toBe(10);
	});

	it("EXPECTED_ONEDEV_TOOLS 由 map 派生：逐位等于叶序（不是手写第二份名单）", () => {
		expect([...EXPECTED_ONEDEV_TOOLS]).toEqual(leafNames);
	});

	it("26 槽的叶归属覆盖 10 叶（无孤儿、无重复；配额见 tool-surface-map.guard）", () => {
		expect(Object.keys(SLOT_TO_LEAF)).toHaveLength(26);
		expect([...new Set(Object.values(SLOT_TO_LEAF))].sort()).toEqual(
			[...TOOL_SURFACE_LEAVES].sort()
		);
	});
});

describe("旧名硬切：act / ready 三处一致地不存在（旧名调用 ⇒ 宿主硬错误）", () => {
	it("注册面没有 onedev_act / onedev_ready（名字消失，不是「还在但拒绝」）", () => {
		expect(registered).not.toContain("onedev_act");
		expect(registered).not.toContain("onedev_ready");
		// 反向：diffToolSurface 把它们判成 unexpected（名单与注册面两个方向都不认识它们）。
		const diff = diffToolSurface([...registered, "onedev_act", "onedev_ready"]);
		expect(diff.missing).toEqual([]);
		expect(diff.unexpected).toEqual(["onedev_act", "onedev_ready"]);
	});

	it("真相源不含旧名（模型从名单里也看不到它们）", () => {
		expect([...EXPECTED_ONEDEV_TOOLS]).not.toContain("onedev_act");
		expect([...EXPECTED_ONEDEV_TOOLS]).not.toContain("onedev_ready");
	});
});

describe("拆面形态：单动作叶不设 action 开关；plan / meta 的枚举恰是决议里的槽", () => {
	it.each([
		"onedev_pull",
		"onedev_build",
		"onedev_attach",
		"onedev_frontier",
		"onedev_migrate",
		"onedev_settings",
	])("%s：无 action 开关（槽 id 就是工具名）", (name) => {
		expect(propsOf(name).action, `${name} 不该有 action 开关`).toBeUndefined();
	});

	it("onedev_plan：action 枚举 = iterations | projects | worklog | audit（顺序即文案顺序）", () => {
		expect(enumConsts(propsOf("onedev_plan").action)).toEqual([
			"iterations",
			"projects",
			"worklog",
			"audit",
		]);
	});

	it("onedev_meta：action 枚举 = context | schema", () => {
		expect(enumConsts(propsOf("onedev_meta").action)).toEqual(["context", "schema"]);
	});
});

describe("露出面：10 叶全 deferred ⇒ 顶层（direct）工具数 = 0（与拆前一致）", () => {
	it('每个注册工具都是 exposure:"deferred"，且 direct 计数恒为 0', () => {
		const notDeferred = surface.tools
			.filter((t) => t.exposure !== "deferred")
			.map((t) => `${t.name}=${t.exposure}`);
		expect(notDeferred).toEqual([]);
		const direct = surface.tools.filter((t) => t.exposure === "direct").length;
		expect(direct, "顶层常驻工具数变了（拆面不许改露出面）").toBe(0);
	});

	it("每个注册工具都声明了 outputSchema（object + additionalProperties:true）", () => {
		for (const tool of surface.tools) {
			const schema = tool.outputSchema as { type?: unknown; additionalProperties?: unknown };
			expect(schema, `${tool.name} 未声明 outputSchema`).not.toBeNull();
			expect(schema.type, `${tool.name} 的 outputSchema 顶层不是 object`).toBe("object");
			expect(
				schema.additionalProperties,
				`${tool.name} 的 outputSchema 必须允许 additionalProperties`
			).toBe(true);
		}
	});
});
