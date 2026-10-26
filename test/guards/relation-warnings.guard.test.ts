/**
 * 守卫：父子关系**告警判据**的纯函数面（pi-onedev#156 追加 · 实战踩坑的 `parentWarning`）。
 *
 * ---------------------------------------------------------------------------
 * 为什么要与 HTTP 轴分家
 * ---------------------------------------------------------------------------
 * `relationWarningsFromLinks` 是"这条 link 边到底算父还是算子"的**唯一判据源**。它的失效形态
 * 全部静默：方向判反 ⇒ 在子票上推进状态时罚告警/漏告警同时发生；把 spec 2(Related) 当子票 ⇒
 * 满屏噪声；父票 id 拿成 targetId ⇒ 文案点名了一张**不相干的票**（比不告警更坏）。
 * 故这里钉精确字符串与**键存在性**，HTTP 侧（`state-transition-target.guard.test.ts` 的 T11）
 * 只负责"接线有没有接上、请求预算对不对"。
 */

import { describe, expect, it } from "vitest";

import {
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

describe("guard: 关系边 → 告警判据（#156 · parentWarning 纯函数面）", () => {
	it("本票是 spec 1 的 **target** ⇒ parentWarning 存在且点名 source 侧（父票）id", () => {
		const w = relationWarningsFromLinks([link(1, 501, 502)], 502);
		expect(has(w, "parentWarning")).toBe(true);
		expect(String(w.parentWarning)).toContain("internal id 501");
		// 变异「父票 id 取 targetId」⇒ 文案里出现 502 ⇒ 红（点名了一张不相干的票）。
		expect(String(w.parentWarning)).not.toContain("internal id 502");
		expect(has(w, "derivationWarning")).toBe(false);
	});

	it("本票是 spec 1 的 **source** ⇒ derivationWarning 存在、parentWarning **键不存在**", () => {
		const w = relationWarningsFromLinks([link(1, 501, 502)], 501);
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
		const w = relationWarningsFromLinks([link(1, 601, 602), link(2, 602, 603)], 602);
		expect(has(w, "parentWarning")).toBe(true);
		expect(has(w, "derivationWarning")).toBe(true);
		expect(String(w.parentWarning)).toContain("internal id 601");
		expect(has(w, "derivationWarning")).toBe(true);
	});

	it("无关票（没有任何边 / 空 links）⇒ 两个键都不存在（不是空字符串）", () => {
		for (const links of [[], [link(1, 511, 512)]]) {
			const w = relationWarningsFromLinks(links, 502);
			expect(has(w, "parentWarning")).toBe(false);
			expect(has(w, "derivationWarning")).toBe(false);
		}
	});

	it("Related(spec 2) 边两个方向都不算父/子（只看 SPEC_SUB_ISSUES）", () => {
		for (const links of [[link(1, 501, 502, 2)], [link(1, 502, 501, 2)]]) {
			const w = relationWarningsFromLinks(links, 502);
			expect(has(w, "parentWarning")).toBe(false);
			expect(has(w, "derivationWarning")).toBe(false);
		}
	});

	it("多父票 ⇒ 文案把**每个**父票 id 都点名（不是只报第一个）", () => {
		const w = relationWarningsFromLinks([link(1, 501, 502), link(2, 503, 502)], 502);
		const text = String(w.parentWarning);
		expect(text).toContain("internal id 501");
		expect(text).toContain("internal id 503");
	});

	it("父票告警文案自带**可执行的下一步**（点明派生规则会留下自动流转评论）", () => {
		const text = String(relationWarningsFromLinks([link(1, 501, 502)], 502).parentWarning);
		expect(text).toContain("父票");
		expect(text).toContain("由子票派生");
		expect(text).toContain("自动流转评论");
	});
});
