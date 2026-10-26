/**
 * 守卫：父子关系**告警判据**的纯函数面（pi-onedev#156 追加 · 实战踩坑的 `parentWarning`）。
 *
 * ---------------------------------------------------------------------------
 * 为什么要与 HTTP 轴分家
 * ---------------------------------------------------------------------------
 * `relationWarningsFromLinks` 是"这条 link 边到底算父还是算子"的**唯一判据源**。它的失效形态
 * 全部静默：方向判反 ⇒ 在子票上推进状态时罚告警/漏告警同时发生；把 spec 2(Related) 当子票 ⇒
 * 满屏噪声；父票 id 拿成 targetId ⇒ 文案点名了一张**不相干的票**（比不告警更坏）。
 * 故这里钉精确字符串、**键存在性**与**引用形态**，HTTP 侧
 * (`state-transition-target.guard.test.ts` 的 T11）只负责"接线有没有接上、请求预算对不对"。
 *
 * 引用形态的判据（`#156` 评论 6117）：解析成功 ⇒ `path#number` / `#number`，**且不得**残留
 * `internal id` / 降级声明；解析失败或编号不可用 ⇒ `internal id <id>` + 降级声明，**且不得**
 * 产出 `#undefined` / `#null` / `#NaN` 这类垃圾引用。
 */

import { describe, expect, it } from "vitest";

import {
	type ParentRef,
	type RelationWarnings,
	relationWarningsFromLinks,
} from "../../dist/issues/relation-warnings.js";
import type { IssueLink } from "../../dist/types.js";

/** spec 1 边：source = 父侧，target = 子侧。 */
function link(id: number, sourceId: number, targetId: number, specId = 1): IssueLink {
	return { id, sourceId, targetId, specId };
}

/** 键存在性判定（`in`，不是"值是不是空的"）。 */
function has(w: RelationWarnings, key: keyof RelationWarnings): boolean {
	return key in w;
}

/** 已解析的父票引用（父票 internal id 501 ↔ `demo/proj#7`，与子票 number 8 刻意错位）。 */
const PARENT_REF: ParentRef = { id: 501, number: 7, projectPath: "demo/proj" };

/** 任何引用都不是垃圾引用：`#undefined` / `#null` / `#NaN` 一律不许出现。 */
function expectNoGarbageRefs(text: string): void {
	for (const junk of ["#undefined", "#null", "#NaN", "id undefined", "id null", "id NaN", "#0"]) {
		expect(text).not.toContain(junk);
	}
}

describe("guard: 关系边 → 告警判据（#156 · parentWarning 纯函数面）", () => {
	it("本票是 spec 1 的 **target** ⇒ parentWarning 存在且点名父票 **web 引用**（不是 internal id）", () => {
		const w = relationWarningsFromLinks([link(1, 501, 502)], 502, [PARENT_REF]);
		expect(has(w, "parentWarning")).toBe(true);
		const text = String(w.parentWarning);
		// 点名父票：`demo/proj#7`（父票 number 7）。变异「不做父票 GET」⇒ 这里退回 internal id ⇒ 红。
		expect(text).toContain("demo/proj#7");
		// 变异「父票 id 取 targetId」⇒ 文案里出现子票（#8 / internal id 502）⇒ 红。
		expect(text).not.toContain("#8");
		expect(text).not.toContain("internal id 502");
		// 解析成功 ⇒ 既没有 internal id 形态，也没有降级声明（否则「解析失败」能被伪装成常态）。
		expect(text).not.toContain("internal id");
		expect(text).not.toContain("解析失败");
		expectNoGarbageRefs(text);
		expect(has(w, "derivationWarning")).toBe(false);
	});

	it("本票是 spec 1 的 **source** ⇒ derivationWarning 存在、parentWarning **键不存在**", () => {
		const w = relationWarningsFromLinks([link(1, 501, 502)], 501, [PARENT_REF]);
		expect(has(w, "derivationWarning")).toBe(true);
		// 变异「父票方向判据写成 sourceId === internalId」⇒ 这里出现 parentWarning ⇒ 红。
		expect(has(w, "parentWarning")).toBe(false);
		// 判反方向的另一半：文案说的是"父票状态由子票派生 + 会被覆盖 + 下次重新派生"
		const text = String(w.derivationWarning);
		expect(text).toContain("由子票派生");
		expect(text).toContain("可能被覆盖");
		expect(text).toContain("重新派生");
	});

	it("中间层（既是被自己父票的 target，又是别人的 source）⇒ 两个键同时存在", () => {
		const w = relationWarningsFromLinks([link(1, 601, 602), link(2, 602, 603)], 602, [
			{ id: 601, number: 21, projectPath: "demo/proj" },
		]);
		expect(has(w, "parentWarning")).toBe(true);
		expect(has(w, "derivationWarning")).toBe(true);
		expect(String(w.parentWarning)).toContain("demo/proj#21");
	});

	it("无关票（没有任何边 / 空 links）⇒ 两个键都不存在（不是空字符串）", () => {
		for (const links of [[], [link(1, 511, 512)]]) {
			const w = relationWarningsFromLinks(links, 502, [PARENT_REF]);
			expect(has(w, "parentWarning")).toBe(false);
			expect(has(w, "derivationWarning")).toBe(false);
		}
	});

	it("Related(spec 2) 边两个方向都不算父/子（只看 SPEC_SUB_ISSUES）", () => {
		for (const links of [[link(1, 501, 502, 2)], [link(1, 502, 501, 2)]]) {
			const w = relationWarningsFromLinks(links, 502, [PARENT_REF]);
			expect(has(w, "parentWarning")).toBe(false);
			expect(has(w, "derivationWarning")).toBe(false);
		}
	});

	it("自指边（source === target === 本票）不算父也不算子（不给自己发告警）", () => {
		const w = relationWarningsFromLinks([link(1, 502, 502)], 502, [PARENT_REF]);
		expect(has(w, "parentWarning")).toBe(false);
		expect(has(w, "derivationWarning")).toBe(false);
	});

	it("多父票 ⇒ 文案把**每个**父票引用都点名（不是只报第一个）", () => {
		const w = relationWarningsFromLinks([link(1, 501, 502), link(2, 503, 502)], 502, [
			PARENT_REF,
			{ id: 503, number: 9, projectPath: "demo/proj" },
		]);
		const text = String(w.parentWarning);
		expect(text).toContain("demo/proj#7");
		expect(text).toContain("demo/proj#9");
	});

	it("降级：父票引用未解析 ⇒ 退回 `internal id` 形态并**显式声明解析失败**（不是静默）", () => {
		const text = String(relationWarningsFromLinks([link(1, 501, 502)], 502).parentWarning);
		expect(text).toContain("internal id 501");
		expect(text).toContain("解析失败");
		expectNoGarbageRefs(text);
	});

	it("编号不可用（缺失 / 0 / 负数 / NaN / 非整数）⇒ 退回 internal id，**绝不**产出垃圾引用", () => {
		const broken: ParentRef[] = [
			{ id: 501 },
			{ id: 501, number: 0 },
			{ id: 501, number: -3 },
			{ id: 501, number: Number.NaN },
			{ id: 501, number: 1.5 },
		];
		for (const ref of broken) {
			const text = String(relationWarningsFromLinks([link(1, 501, 502)], 502, [ref]).parentWarning);
			expect(text).toContain("internal id 501");
			expect(text).toContain("解析失败");
			expectNoGarbageRefs(text);
		}
	});

	it("父票项目未知（无 projectPath）⇒ 裸 `#number`（不猜路径、不额外请求），仍不产垃圾引用", () => {
		// 跨项目/项目路径拿不到时**不加错前缀**：前缀需要额外一次项目 GET，预算不允许也不该猜。
		const text = String(
			relationWarningsFromLinks([link(1, 501, 502)], 502, [{ id: 501, number: 7 }]).parentWarning
		);
		expect(text).toContain("#7");
		expect(text).not.toContain("internal id");
		expect(text).not.toContain("demo/proj");
		expectNoGarbageRefs(text);
	});

	it("父票告警文案自带**可执行的下一步**（点明派生规则会留下自动流转评论）", () => {
		const text = String(
			relationWarningsFromLinks([link(1, 501, 502)], 502, [PARENT_REF]).parentWarning
		);
		expect(text).toContain("父票");
		expect(text).toContain("由子票派生");
		expect(text).toContain("自动流转评论");
		expect(text).toContain("pi-onedev#158");
	});
});
