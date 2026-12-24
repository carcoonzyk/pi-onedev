/**
 * 共享判据 `src/anchor-edits.ts` 的**算法面**守卫（pi-onedev#193 / 决议 #188 comment 12280）。
 *
 * 为什么这一层单独成文件：它是 issue 正文（`descriptionEdits`）与评论（`edits`）的**唯一**
 * 匹配/断言实现。判据只有一份 ⇒ 任何一条放宽都必须在这里被钉住，而不是在两个适配器里
 * 各写一半（两套判据必然漂移）。
 *
 * 验收轴（对契约逐条对应）：
 *   1. exact-first + 倒序 splice，delta 逐字段（anchor / 行号 / 长度 / matchedBy）
 *   2. 非增量：所有 edits 对**同一份原文**求位置
 *   3. 重叠区间拒绝
 *   4. 重叠出现 = 歧义（`aaa` 里找 `aa` 算 2 次 ⇒ 拒绝）
 *   5. 行尾空白是**唯一**放宽项（`matchedBy: "trailing-whitespace"`），且锚点外字节逐字不变
 *   6. 不做别的改写（弯引号 / 全角标点**明确不命中**，绝不静默 ASCII 化）
 *   7. 形状前置（空数组 / 空锚点 / oldText===newText）与最终无变化
 *   8. 参数宽容（JSON 字符串 / 单个对象）与错误文案点名现场
 */
import { describe, expect, it } from "vitest";

import {
	type AnchorEditSite,
	anchorCandidates,
	matchOffsets,
	normalizeAnchorEdits,
	planAnchorEdits,
} from "../src/anchor-edits.js";
import { OneDevError } from "../src/client.js";

const SITE: AnchorEditSite = { label: "comment#9263", param: "edits" };

/** 计划必须**结构化失败**（OneDevError + VALIDATION），且文案能点名现场。 */
function planError(original: string, edits: unknown): OneDevError {
	const err = (() => {
		try {
			planAnchorEdits(original, edits, SITE);
			return null;
		} catch (e) {
			return e;
		}
	})();
	expect(err, "该批次没有失败，但它必须失败（全或无）").toBeInstanceOf(OneDevError);
	const dev = err as OneDevError;
	expect(dev.code).toBe("VALIDATION");
	return dev;
}

describe("guard: anchor-edits 共享判据（pi-onedev#193）", () => {
	it("轴1 · exact 命中：内容逐字、delta 逐字段（anchor/行号/长度/matchedBy）", () => {
		const ORIGINAL = "## Title\n\n旧目标：把正文改对\n\n尾巴\n";
		const plan = planAnchorEdits(
			ORIGINAL,
			[{ oldText: "旧目标：把正文改对", newText: "新目标：已改对" }],
			SITE
		);
		expect(plan.content).toBe("## Title\n\n新目标：已改对\n\n尾巴\n");
		expect(plan.deltas).toHaveLength(1);
		const d = plan.deltas[0] as (typeof plan.deltas)[number];
		expect(d.index).toBe(0);
		expect(d.matches).toBe(1);
		expect(d.startLine).toBe(3);
		expect(d.endLine).toBe(3);
		expect(d.oldLength).toBe("旧目标：把正文改对".length);
		expect(d.newLength).toBe("新目标：已改对".length);
		expect(d.deltaLength).toBe("新目标：已改对".length - "旧目标：把正文改对".length);
		expect(d.matchedBy).toBe("exact");
		expect(d.anchor).toBe("旧目标：把正文改对");
	});

	it("轴2 · 非增量：第一条的新文制造出第二条锚点的副本，仍必须按**原文**定位成功", () => {
		// 同一份原文 ⇒ 第二条锚点定位到原文的 bar（唯一）⇒ "foo bar\nBAR\nbaz\n"
		// 增量应用   ⇒ 第一条把 "foo\n" 换成 "foo bar\n" 后正文里有 2 处 "bar\n" ⇒ 报歧义
		const ORIGINAL = "foo\nbar\nbaz\n";
		const plan = planAnchorEdits(
			ORIGINAL,
			[
				{ oldText: "foo\n", newText: "foo bar\n" },
				{ oldText: "bar\n", newText: "BAR\n" },
			],
			SITE
		);
		expect(plan.content).toBe("foo bar\nBAR\nbaz\n");
		expect(plan.deltas.map((d) => d.startLine)).toEqual([1, 2]);
	});

	it("轴3 · 重叠区间拒绝（排序后 prev.end > cur.start）", () => {
		const err = planError("one\ntwo\nthree\n", [
			{ oldText: "one\ntwo\n", newText: "ONE\n" },
			{ oldText: "two\nthree\n", newText: "THREE\n" },
		]);
		expect(err.message).toContain("重叠");
		expect(err.message).toContain("edits[0]");
		expect(err.message).toContain("edits[1]");
	});

	it("轴4 · 重叠出现 = 歧义：aaa 里找 aa 必须算 2 次并拒绝（非重叠计数会静默改第一处）", () => {
		expect(matchOffsets("aaaa", "aaa")).toEqual([0, 1]);
		const err = planError("aaa", [{ oldText: "aa", newText: "X" }]);
		expect(err.message).toContain("命中 2 次");
		expect(err.message).toContain("命中位置");
		expect(err.message).toContain("第 1 行");
	});

	it("轴5 · 行尾空白是**唯一**放宽项：两向命中、matchedBy 可见、锚点外字节逐字不变", () => {
		// (a) 原文行尾多空格，锚点没有
		const spaced = planAnchorEdits(
			"line one   \nline two",
			[{ oldText: "line one\n", newText: "line ONE\n" }],
			SITE
		);
		expect(spaced.content).toBe("line ONE\nline two");
		expect(spaced.deltas[0]?.matchedBy).toBe("trailing-whitespace");
		expect(spaced.deltas[0]?.oldLength).toBe("line one   \n".length);
		expect(spaced.deltas[0]?.newLength).toBe("line ONE\n".length);

		// (b) 锚点行尾多空格，原文没有
		const tight = planAnchorEdits(
			"alpha\nbeta",
			[{ oldText: "alpha   \n", newText: "ALPHA\n" }],
			SITE
		);
		expect(tight.content).toBe("ALPHA\nbeta");
		expect(tight.deltas[0]?.matchedBy).toBe("trailing-whitespace");

		// (c) 字节保真：锚点之外（含全角标点）逐字不变
		const keep = planAnchorEdits(
			"前缀 中文：target   \n尾行",
			[{ oldText: "target\n", newText: "TARGET\n" }],
			SITE
		);
		expect(keep.content).toBe("前缀 中文：TARGET\n尾行");
		expect(keep.content.startsWith("前缀 中文：")).toBe(true);
	});

	it("轴6 · 不做别的改写：弯引号 / 全角标点不一致 ⇒ **明确不命中**，绝不静默 ASCII 化", () => {
		const ORIGINAL = "他说：“对”\n尾巴\n";
		// 锚点用 ASCII 引号 ⇒ 0 命中（若做 NFKC / 引号映射就会"成功"并改写原文）
		const err = planError(ORIGINAL, [{ oldText: '他说："对"', newText: "他说：错" }]);
		expect(err.message).toContain("命中 0 次");
		expect(err.message).toContain("最近锚点候选");
		expect(err.message).toContain("第 1 行");
		// 成功路径同样不得顺带 ASCII 化被触碰行里的全角标点
		const plan = planAnchorEdits(ORIGINAL, [{ oldText: "尾巴", newText: "尾句" }], SITE);
		expect(plan.content).toBe("他说：“对”\n尾句\n");
	});

	it("轴7 · 形状前置：空数组 / 空锚点 / oldText===newText / 最终无变化 全部拒绝", () => {
		expect(planError("abc", []).message).toContain("为空数组");
		expect(planError("abc", [{ oldText: "", newText: "x" }]).message).toContain(
			"oldText 缺失或为空字符串"
		);
		expect(planError("abc", [{ oldText: "abc", newText: "abc" }]).message).toContain("完全相同");
		expect(planError("abc", "nope").message).toContain("必须是数组");
		// 两条合法 edit 合成后与原文字节完全相同 ⇒ 拒绝（服务端会 200 但 revisionCount 不动）
		expect(
			planError("xy", [
				{ oldText: "x", newText: "xy" },
				{ oldText: "y", newText: "" },
			]).message
		).toContain("字节完全相同");
	});

	it("轴8 · 错误文案点名**现场**（issue#175 / comment#9263）与真实参数名", () => {
		const issueSite: AnchorEditSite = { label: "issue#175", param: "descriptionEdits" };
		const err = (() => {
			try {
				planAnchorEdits("正文", [{ oldText: "缺失锚点", newText: "x" }], issueSite);
				return null;
			} catch (e) {
				return e as OneDevError;
			}
		})();
		expect(err?.message).toContain("descriptionEdits[0]");
		expect(err?.message).toContain("现场 issue#175");
	});

	it("轴9 · 参数宽容：JSON 字符串 / 单个对象都归一到同一份合法批次", () => {
		const original = "alpha\nbeta\n";
		const asString = normalizeAnchorEdits('{"oldText":"beta","newText":"BETA"}', SITE);
		expect(asString).toEqual([{ oldText: "beta", newText: "BETA" }]);
		expect(planAnchorEdits(original, asString, SITE).content).toBe("alpha\nBETA\n");
		const asObject = normalizeAnchorEdits({ oldText: "alpha", newText: "ALPHA" }, SITE);
		expect(planAnchorEdits(original, asObject, SITE).content).toBe("ALPHA\nbeta\n");
		// 非法 JSON 是 VALIDATION（不静默当成"没给"）
		expect(() => normalizeAnchorEdits("{not json", SITE)).toThrow(OneDevError);
		// 非数组非对象（42）同样是 VALIDATION，且点名参数
		const err = (() => {
			try {
				normalizeAnchorEdits(42, SITE);
				return null;
			} catch (e) {
				return e as OneDevError;
			}
		})();
		expect(err?.message).toContain("edits 必须是数组或单个");
	});

	it("轴10 · 候选行排序：最相似的行排第一且行号 1-based；空文本给空集", () => {
		const doc = ["## Destination", "", "旧目标：把正文改对", "", "## Notes", "", "笔记一行"].join(
			"\n"
		);
		const top = anchorCandidates(doc, "旧目标：把正文改错");
		expect(top.length).toBeGreaterThan(0);
		expect(top[0]?.line).toBe(3);
		expect(top[0]?.text).toBe("旧目标：把正文改对");
		expect(anchorCandidates("", "任何")).toEqual([]);
	});
});
