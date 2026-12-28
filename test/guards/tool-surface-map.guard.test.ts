/**
 * 守卫：**26 槽 → 10 叶**判决面与 golden 的 action 枚举交叉校验（pi-onedev#211）。
 *
 * 判据来源：`#209` resolution 13561 —— 事实（golden 的 action 枚举）与判决（`SLOT_TO_LEAF`）
 * 分居两处、**双向对账**。本文件守的正是这道对账的两个方向：
 *
 *   - golden 派生出、map 里没有的槽 ⇒ `unmapped` 非空 ⇒ 红（"golden 出现未归位槽"）；
 *   - map 里有、golden 没派生的槽 ⇒ `ghost` 非空 ⇒ 红（"map 出现幽灵槽"）；
 *   - 有叶无槽 ⇒ `orphanLeaves` 非空 ⇒ 红；golden 重复派生同一槽 ⇒ `duplicated` 非空 ⇒ 红。
 *
 * 两向变异都走**真派生路径**（`goldenSlotIds` 吃一份变异过的 golden JSON），不是自己拼一个
 * 假数组喂断言 —— 否则变异证明不了"派生 + 对账"这条链在生产形态下会红。
 *
 * ## 机器守什么、不守什么（`#209` §3 的同一纪律）
 * 机器守**键集**（不多不少不重、全覆盖）与**叶全集**；"某个槽归到某叶**是否正确**"是语义判断，
 * 只能 reviewer 判 —— 机器不装懂。（把归属表逐行抄进测试只会造出第二份判决，且改一处忘一处。）
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { assertFieldsShape } from "../../src/issues/field-shape.js";
import { KNOWN_ISSUE_FIELDS } from "../../src/issues/known-fields.js";
import {
	ASSIGNEES_CLEAR_VERDICT,
	LEAF_TOOL_NAMES,
	LEGACY_FACE_CHECKS,
	LEGACY_ONEDEV_FACES,
	SLOT_TO_LEAF,
	type SlotCensus,
	TOOL_SURFACE_LEAVES,
	censusOk,
	slotCensus,
} from "../../src/tool-surface-map.js";
import { goldenSlotIds } from "../support/tool-surface-census.js";

/** golden 里本守卫真正用到的形状（其余字段不参与这条判据）。 */
interface RawActionBranch {
	const?: string;
}

interface RawTool {
	name?: string;
	parameters?: { properties?: { action?: { anyOf?: RawActionBranch[] } } };
}

interface RawGolden {
	tools?: RawTool[];
}

const rawGolden = JSON.parse(
	readFileSync(new URL("../support/tool-surface-golden.json", import.meta.url), "utf8")
) as RawGolden;

/** 真实派生：golden 的 action 枚举 → 槽全集（不是手写清单）。 */
const derivedSlots = goldenSlotIds(rawGolden);

/**
 * 深拷贝一份 golden 再改 `onedev_plan` 的 action 枚举（不碰真实文件）。
 * pi-onedev#214：`onedev_act` 已退场；`onedev_plan` 是仍带多动作枚举的叶（4 槽）。
 */
function goldenWithPlanActions(next: readonly string[]): RawGolden {
	const clone = structuredClone(rawGolden);
	const plan = clone.tools?.find((t) => t.name === "onedev_plan");
	const anyOf = plan?.parameters?.properties?.action?.anyOf;
	if (anyOf === undefined) throw new Error("夹具失效：golden 里找不到 onedev_plan 的 action 枚举");
	plan.parameters.properties.action.anyOf = next.map((c) => ({ const: c }));
	return clone;
}

const PLAN_ACTIONS = (rawGolden.tools ?? [])
	.find((t) => t.name === "onedev_plan")
	?.parameters?.properties?.action?.anyOf?.map((b) => b.const)
	.filter((c): c is string => typeof c === "string");

/** 空 census 的形状（四个缺口清单全空 + 两侧计数）。 */
function emptyCensus(count: number): SlotCensus {
	return {
		unmapped: [],
		ghost: [],
		orphanLeaves: [],
		duplicated: [],
		quotaViolations: [],
		derivedCount: count,
		mappedCount: count,
	};
}

describe("槽全集：从 golden 的 action 枚举派生（不手写第二份枚举）", () => {
	it("派生出票面的 26 槽，且每个槽都是 `工具名` 或 `工具名.action` 形态", () => {
		expect(derivedSlots.length, `派生结果：${JSON.stringify(derivedSlots)}`).toBe(26);
		for (const slot of derivedSlots) {
			expect(slot).toMatch(/^onedev_[a-z]+(\.[a-z_]+)?$/);
		}
		// 防空集恒真：单动作工具（无 action 开关）也必须派生出 1 槽，而不是 0。
		expect(derivedSlots).toContain("onedev_frontier");
	});

	it("map 与 golden 双向一致：四个缺口清单全空，两侧计数都是 25", () => {
		expect(slotCensus(derivedSlots)).toEqual(emptyCensus(26));
		expect(censusOk(slotCensus(derivedSlots))).toBe(true);
	});

	it("🔴 方向一：golden 出现未归位槽 ⇒ unmapped 非空（走真派生路径）", () => {
		const mutated = goldenWithPlanActions([...(PLAN_ACTIONS ?? []), "undeclaredAction"]);
		const census = slotCensus(goldenSlotIds(mutated));
		expect(censusOk(census)).toBe(false);
		expect(census.unmapped).toEqual(["onedev_plan.undeclaredAction"]);
		expect(census.ghost).toEqual([]);
		expect(census).toMatchObject({ derivedCount: 27, mappedCount: 26 });
	});

	it("🔴 方向二：golden 少了一个真槽 ⇒ ghost 非空（map 里那条就成了幽灵槽）", () => {
		// 去掉 plan 的一个真槽（audit）：map 里那条就成了幽灵槽。
		const mutated = goldenWithPlanActions((PLAN_ACTIONS ?? []).filter((a) => a !== "audit"));
		const census = slotCensus(goldenSlotIds(mutated));
		expect(censusOk(census)).toBe(false);
		expect(census.ghost).toEqual(["onedev_plan.audit"]);
		expect(census.unmapped).toEqual([]);
		expect(census).toMatchObject({ derivedCount: 25, mappedCount: 26 });
	});

	it("🔴 golden 重复派生同一槽 ⇒ duplicated 非空（防'重复也全等'的假绿）", () => {
		const mutated = goldenWithPlanActions([...(PLAN_ACTIONS ?? []), "audit"]);
		const census = slotCensus(goldenSlotIds(mutated));
		expect(censusOk(census)).toBe(false);
		expect(census.duplicated).toEqual(["onedev_plan.audit"]);
		// 重复不影响集合，只被 duplicated 抓到 —— 这正是这条判据存在的理由。
		expect(census.unmapped).toEqual([]);
		expect(census.ghost).toEqual([]);
	});
});

describe("叶全集：无孤儿、命名硬切无 alias", () => {
	it("10 叶全集恰好被 SLOT_TO_LEAF 用满（有叶无槽即 orphan）", () => {
		expect(TOOL_SURFACE_LEAVES.length).toBe(10);
		expect([...new Set(Object.values(SLOT_TO_LEAF))].sort()).toEqual(
			[...TOOL_SURFACE_LEAVES].sort()
		);
		expect(slotCensus(derivedSlots).orphanLeaves).toEqual([]);
	});

	it("LEAF_TOOL_NAMES 与叶一一对应，且全是 onedev_<对象>；旧名 ready/act 不残留", () => {
		expect(Object.keys(LEAF_TOOL_NAMES).sort()).toEqual([...TOOL_SURFACE_LEAVES].sort());
		const names = Object.values(LEAF_TOOL_NAMES);
		expect(new Set(names).size).toBe(10);
		expect(names.filter((n) => !n.startsWith("onedev_"))).toEqual([]);
		// 硬切、不留 alias（#204 §4）：旧名一个都不许出现在目标叶名里。
		expect(names.filter((n) => n === "onedev_ready" || n === "onedev_act")).toEqual([]);
		expect(LEAF_TOOL_NAMES.frontier).toBe("onedev_frontier");
	});
});

describe("分叶配额：决议算术 10/4/1/1/1/4/2/1 + migrate 1（跨叶搬运的第二道网）", () => {
	/**
	 * 本守卫**故意**自带一份决议算术，而不去读 `src/tool-surface-map.ts` 里的配额常量：
	 * 守卫不许信任它正在守的东西（否则"把槽搬到别的叶 + 顺手同改配额"就零阻力）。
	 * 覆盖对账看不见"搬运"（集合没变），这一行看得见 —— 等大叶之间的搬运仍属语义判断，
	 * 只能 reviewer 判（已声明）。
	 */
	const RESOLVED_LEAF_COUNTS = {
		issue: 10,
		comment: 4,
		frontier: 1,
		pull: 1,
		build: 1,
		plan: 4,
		meta: 2,
		attach: 1,
		migrate: 1,
		settings: 1,
	} as const;

	it("每叶槽数 = 决议数，总和 26（并集覆盖判据之外的搬运可见性）", () => {
		expect(Object.keys(RESOLVED_LEAF_COUNTS).sort()).toEqual([...TOOL_SURFACE_LEAVES].sort());
		const counts = new Map<string, number>();
		for (const leaf of Object.values(SLOT_TO_LEAF)) counts.set(leaf, (counts.get(leaf) ?? 0) + 1);
		const actual = Object.fromEntries(
			TOOL_SURFACE_LEAVES.map((leaf) => [leaf, counts.get(leaf) ?? 0])
		);
		expect(actual).toEqual(RESOLVED_LEAF_COUNTS);
		expect([...counts.values()].reduce((a, b) => a + b, 0)).toBe(26);
	});

	it("census 的配额维度为空且被 censusOk 纳入（不是只写在注释里）", () => {
		const census = slotCensus(derivedSlots);
		expect(census.quotaViolations).toEqual([]);
		// 反向：伪造一份"通过集合对账却违反配额"的 census ⇒ censusOk 必须为 false。
		expect(censusOk({ ...census, quotaViolations: ["issue: 9 ≠ 10"] })).toBe(false);
	});
});

describe("旧 10 面 → 今日槽位核对表（键集不多不少不重、每行可解析）", () => {
	it("10 面恰好一一对应（漏一面 / 多一面 / 重名面都判红）", () => {
		const faces = LEGACY_FACE_CHECKS.map((r) => r.face);
		expect(new Set(faces).size).toBe(faces.length);
		expect([...faces].sort()).toEqual([...LEGACY_ONEDEV_FACES].sort());
	});

	it("每行点名的槽都是真实槽，且叶与行声明一致（悬空槽 = 红）", () => {
		for (const row of LEGACY_FACE_CHECKS) {
			expect(row.slots.length, `${row.face} 未点名任何槽`).toBeGreaterThan(0);
			for (const slot of row.slots) {
				expect(Object.hasOwn(SLOT_TO_LEAF, slot), `${row.face} 点名了不存在的槽 ${slot}`).toBe(
					true
				);
				expect(SLOT_TO_LEAF[slot], `${row.face} 的 ${slot} 叶不一致`).toBe(row.leaf);
			}
			// 收窄/拆分必须写清落点；全等面写 null（"无话可说"要显式，不留空串）。
			if (row.shape === "exact") expect(row.note).toBeNull();
			else expect(row.note, `${row.face} 是 ${row.shape} 却没有说明`).toBeTruthy();
		}
	});

	it("assignees 面的落点是 fields 通道 + claim（get/set/clear 都不另立槽）", () => {
		const row = LEGACY_FACE_CHECKS.find((r) => r.face === "assignees");
		if (row === undefined) throw new Error("夹具失效：核对表里没有 assignees 行");
		expect([...row.slots].sort()).toEqual(
			["onedev_issue.claim", "onedev_issue.get", "onedev_issue.update"].sort()
		);
	});
});

describe("待核项 assignees.clear：可表达（fields.Assignees: []）", () => {
	it("结论载荷过得了客户端形状校验，且字段名在字段池真相源里", () => {
		expect(ASSIGNEES_CLEAR_VERDICT.verdict).toBe("expressible");
		const fields: Record<string, unknown> = { ...ASSIGNEES_CLEAR_VERDICT.fields };
		expect(() => assertFieldsShape(fields)).not.toThrow();
		expect(Object.keys(fields)).toEqual(["Assignees"]);
		expect(KNOWN_ISSUE_FIELDS.includes("Assignees")).toBe(true);
		expect(ASSIGNEES_CLEAR_VERDICT.evidence.length).toBeGreaterThan(0);
		expect(ASSIGNEES_CLEAR_VERDICT.handling.length).toBeGreaterThan(0);
	});

	it("反证：null 与空对象在客户端就被拒 ⇒ `[]` 是唯一直达清空语义的写法", () => {
		expect(() => assertFieldsShape({ Assignees: null })).toThrow(/静默无操作/);
		expect(() => assertFieldsShape({})).toThrow(/空对象/);
	});
});
