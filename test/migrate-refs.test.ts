/**
 * 迁移引用重写（pi-onedev#196 / #189 §3）行为测试。
 *
 * 判据：集合内改新号、集合外限定为 `{sourceProject}#N`、集合内但目标号未知 ⇒ unresolved
 * 且**仍限定**（绝不让裸号落到目标项目）；已限定引用/URL fragment/hex/代码包裹不动。
 */
import { describe, expect, it } from "vitest";

import {
	type RefMapping,
	findBareIssueRefs,
	rewriteIssueRefs,
	scanIssueRefs,
} from "../src/migrate/refs.js";

const MAP: RefMapping[] = [
	{ from: 42, to: 77 },
	{ from: 196, to: null },
];

function rewrite(text: string, mappings: RefMapping[] = MAP) {
	return rewriteIssueRefs(text, { sourceProject: "src/proj", mappings });
}

describe("migrate refs: 集合内改写 / 集合外限定（#189 §3）", () => {
	it("集合内且有新号 ⇒ #N 改写成新号", () => {
		const { text, report } = rewrite("see #42 and #42 again");
		expect(text).toBe("see #77 and #77 again");
		expect(report.rewritten).toBe(2);
		expect(report.qualified).toBe(0);
		expect(report.unresolved).toBe(0);
	});

	it("集合内但目标号未知（dry-run 未建单）⇒ 限定为源项目号并计入 unresolved", () => {
		const { text, report } = rewrite("blocked by #196");
		expect(text).toBe("blocked by src/proj#196");
		expect(report.unresolved).toBe(1);
		expect(report.rewritten).toBe(0);
		expect(report.qualified).toBe(0);
	});

	it("集合外 ⇒ 限定为 {sourceProject}#{N}（防止在目标项目里错指真实 #N）", () => {
		const { text, report } = rewrite("related #7, #8");
		expect(text).toBe("related src/proj#7, src/proj#8");
		expect(report.qualified).toBe(2);
	});

	it("已限定项目路径 / URL / 代码 / 链接目标里的 #N 原样保留（这些不是正文引用）", () => {
		const input = [
			"src/proj#42",
			"other/proj#42",
			"https://example.test/page#42",
			"`#42`",
			"[anchor](#42)",
			"[docs]: https://example.test/x#42",
		].join(" ");
		const { text, report } = rewrite(input);
		expect(text).toBe(input);
		expect(report.occurrences).toBe(0);
	});

	// 权威：server-core entityreference/ReferenceUtils.java:28 的 PATTERN
	//   (?<prefix>^|\W+)(?<type>(issue|build|workspace|pr|(pull\s+request))\s+)?
	//   (?<reference>(((?<projectPath>\w([\w-/\.]*\w)?)?#)|((?<projectKey>[A-Z][A-Z]+)-))(?<number>\d+))(?=$|\W+)
	// \W 是 Java 默认 ASCII 语义 ⇒ 只有 ASCII 词字符前缀（a#1 / proj#1 / other/x#1）不算裸号；
	// 连字符、冒号、括号、引号、CJK 前缀**都会**被渲染成"当前项目引用"（评审 P1-1）。
	it('Word-boundary 之外的一切前缀都不算限定：-#7 / (#8) / :#9 / "#10" 必须限定', () => {
		const cases: Array<[string, string]> = [
			["问题-#7", "问题-src/proj#7"],
			["see (#8)", "see (src/proj#8)"],
			["note:#9", "note:src/proj#9"],
			['he said "#10"', 'he said "src/proj#10"'],
			["a-#11", "a-src/proj#11"],
		];
		for (const [input, expected] of cases) {
			const { text, report } = rewrite(input);
			expect(text, input).toBe(expected);
			expect(report.qualified, input).toBe(1);
			expect(findBareIssueRefs(text), input).toEqual([]);
		}
		// 扫描器与改写器同源：扫描结果不得自相矛盾。
		expect(scanIssueRefs('-#7 (#8) :#9 "#10"').map((o) => o.number)).toEqual([7, 8, 9, 10]);
	});

	it("行内代码与围栏代码里的 #N 不动（OneDev IGNORED_TAGS = {code, a}）", () => {
		const input = ["```", "fenced #42", "```", "inline `#43` ok", "outside #44"].join("\n");
		const expected = ["```", "fenced #42", "```", "inline `#43` ok", "outside src/proj#44"].join(
			"\n"
		);
		const { text, report } = rewrite(input);
		expect(text).toBe(expected);
		expect(report.occurrences).toBe(1);
	});

	// 评审 P2-1：类型化引用**跳过**等于让它落进目标项目后错指目标项目的 build #3
	// （与裸 issue 号同构）。权威 PATTERN 允许 type 组与 projectPath 组并存 ⇒ 限定。
	it("类型化非 issue 引用（build/workspace/pr/pull request）限定为 {type} {project}#N，绝不按 issue 映射改号", () => {
		const { text, report } = rewrite("build #3 / workspace #4 / pull request #5 / issue #42");
		expect(text).toBe(
			"build src/proj#3 / workspace src/proj#4 / pull request src/proj#5 / issue #77"
		);
		expect(report.typedQualified).toBe(3);
		expect(
			report.details.filter((d) => d.typed !== null && d.typed !== "issue").map((d) => d.typed)
		).toEqual(["build", "workspace", "pull request"]);
		// 关键语义：类型化引用的号 **不是** issue 号 ⇒ 即便号在映射表里也不得改成新 issue 号。
		const mapped = rewrite("build #42", [{ from: 42, to: 77 }]);
		expect(mapped.text).toBe("build src/proj#42");
		expect(mapped.report.rewritten).toBe(0);
		expect(mapped.report.typedQualified).toBe(1);
		// 自检覆盖类型化形态：扫描器把它们算作 occurrence（因此漏改会被 findBareIssueRefs 抓住）。
		expect(scanIssueRefs("build #3").map((o) => ({ raw: o.raw, typed: o.typed }))).toEqual([
			{ raw: "#3", typed: "build" },
		]);
		expect(findBareIssueRefs(text, [77])).toEqual([]);
	});

	it("CSS 颜色样的 3/6 位 hex 只做安全限定（不静默留裸号），并单独标记 ambiguous", () => {
		const { text, report } = rewrite(
			"color: #123456 / bg: #abc / color: #123 / 真引用 #42 与 #196"
		);
		expect(text).toBe(
			"color: src/proj#123456 / bg: #abc / color: src/proj#123 / 真引用 #77 与 src/proj#196"
		);
		// #123456（六位，工单号不可能）与 color: #123（CSS 分隔符紧邻）⇒ 2 条歧义。
		expect(report.ambiguous).toBe(2);
		expect(report.details.find((d) => d.from === 123456)?.ambiguous).toBe("hex-color-like");
		expect(report.details.find((d) => d.from === 123)?.ambiguous).toBe("hex-color-like");
		// 三位工单号（#196）不因长度被误判成颜色；真引用 #42 也不是。
		expect(report.details.find((d) => d.from === 196)?.ambiguous).toBeNull();
		expect(report.details.find((d) => d.from === 42)?.ambiguous).toBeNull();
		// #77 是本次改写产出的目标号（目标项目里的合法裸号），其余裸号必须为 0。
		expect(findBareIssueRefs(text, [77])).toEqual([]);
	});

	it("输出里不存在任何裸引用（全量复扫为空）——target 正文安全不变量", () => {
		const input = "a #42 b src/proj#42 c other/x#9 d #196 e https://x.test/#3";
		const { text } = rewrite(input);
		// 改写目标号 #77 是目标项目里的合法裸号；除它之外的裸号必须为 0。
		expect(findBareIssueRefs(text, [77])).toEqual([]);
		expect(findBareIssueRefs(text)).toEqual([
			{ number: 77, index: 2, end: 5, raw: "#77", line: 1, typed: null },
		]);
	});

	it("明细带行号/上下文，且计数是全域计数、明细按上限截断", () => {
		const lines = Array.from({ length: 60 }, (_, i) => `line ${String(i + 1)} #${String(i + 1)}`);
		const { report } = rewriteIssueRefs(lines.join("\n"), {
			sourceProject: "src/proj",
			mappings: [],
			detailLimit: 50,
		});
		expect(report.qualified).toBe(60);
		expect(report.occurrences).toBe(60);
		expect(report.details).toHaveLength(50);
		expect(report.detailsTruncated).toBe(true);
		expect(report.details[0]).toMatchObject({ kind: "qualified", from: 1, line: 1 });
		expect(report.details[49].line).toBe(50);
	});

	it("扫描器只认裸号：限定引用、URL fragment、行首标题、多位数边界", () => {
		expect(scanIssueRefs("x #12 y").map((o) => o.number)).toEqual([12]);
		expect(scanIssueRefs("a#12").map((o) => o.number)).toEqual([]);
		expect(scanIssueRefs("#12abc").map((o) => o.number)).toEqual([]);
		expect(scanIssueRefs("# 12").map((o) => o.number)).toEqual([]);
		expect(scanIssueRefs("#1234567").map((o) => o.number)).toEqual([1234567]);
	});

	it("mapping 报表按 from 排序，未映射集合为空时不产生任何改写", () => {
		const { text, report } = rewrite("nothing to rewrite", []);
		expect(text).toBe("nothing to rewrite");
		expect(report.mapping).toEqual([]);
		expect(report.occurrences).toBe(0);
		expect(rewrite("#42 #196").report.mapping).toEqual([
			{ from: 42, to: 77 },
			{ from: 196, to: null },
		]);
	});
});
