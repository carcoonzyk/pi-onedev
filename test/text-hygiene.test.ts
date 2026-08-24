/**
 * text-hygiene unit tests: foolproof mojibake guard on write paths.
 * literal \n/\t auto-fix OUTSIDE code spans; code spans + double-escaped \\n
 * untouched; mojibake detect-not-fix with Chinese notices; clean passthrough.
 */
import { describe, expect, it } from "vitest";

const { analyzeAndFix } = await import(
	new URL("../dist/text-hygiene.js", import.meta.url).pathname
);

describe("analyzeAndFix literal escapes", () => {
	it("fixes literal \\n outside code spans", () => {
		const r = analyzeAndFix("第一行\\n第二行");
		expect(r.fixed).toBe("第一行\n第二行");
		expect(r.notices.length).toBe(1);
		expect(r.notices[0]).toContain("自动修复");
	});

	it("fixes \\r\\n, \\r and \\t", () => {
		expect(analyzeAndFix("a\\r\\nb").fixed).toBe("a\r\nb");
		expect(analyzeAndFix("a\\rb").fixed).toBe("a\rb");
		const t = analyzeAndFix("col1\\tcol2");
		expect(t.fixed).toBe("col1\tcol2");
	});

	it("preserves literal escapes INSIDE inline backticks", () => {
		const src = "用 `a\\nb` 打印"; // single literal backslash-n inside the code span
		const r = analyzeAndFix(src);
		expect(r.fixed).toBe(src);
		expect(r.notices).toEqual([]);
	});

	it("preserves literal escapes INSIDE fenced code blocks", () => {
		// realistic markdown: real newlines structure the fence; only prose
		// carries literal escapes that need fixing
		const src = [
			"说明如下：\\n", // prose literal escape -> fixed
			"```js",
			'const s = "a\\\\nb";', // inside fence -> verbatim
			"```",
			"结束\\n收尾", // prose again -> fixed
		].join("\n");
		const r = analyzeAndFix(src);
		expect(r.fixed).toBe(
			["说明如下：\n", "```js", 'const s = "a\\\\nb";', "```", "结束\n收尾"].join("\n")
		);
		expect(r.notices.length).toBe(1);
	});

	it("regression: single \\n inside a CLOSED fence stays verbatim, prose after it still fixed", () => {
		const src = ["```", "x\\ny", "```", "tail\\nend"].join("\n");
		const r = analyzeAndFix(src);
		expect(r.fixed).toBe(["```", "x\\ny", "```", "tail\nend"].join("\n"));
		expect(r.notices.length).toBe(1);
		expect(r.notices[0]).toContain("自动修复");
	});

	it("probe: closed fence followed by clean tail is a pure passthrough", () => {
		const src = ["```", "x\\ny", "```", "tail"].join("\n");
		const r = analyzeAndFix(src);
		expect(r.fixed).toBe(src);
		expect(r.notices).toEqual([]);
	});

	it("leaves double-escaped \\\\n untouched (conservative)", () => {
		const r = analyzeAndFix("literal \\\\n stays");
		expect(r.fixed).toBe("literal \\\\n stays");
		expect(r.notices).toEqual([]);
	});
});

describe("analyzeAndFix mojibake detection (detect-not-fix)", () => {
	it("flags double-encoded UTF-8 fragments with a Chinese notice, text unchanged", () => {
		const src = "cafÃ© 与 ä¸­æ–‡ 混排";
		const r = analyzeAndFix(src);
		expect(r.fixed).toBe(src);
		expect(r.notices.length).toBe(1);
		expect(r.notices[0]).toContain("疑似乱码（双重编码）");
		expect(r.notices[0]).toContain("已保留原样，请检查原文");
	});

	it("flags U+FFFD replacement characters", () => {
		const src = "broken\uFFFDbits";
		const r = analyzeAndFix(src);
		expect(r.fixed).toBe(src);
		expect(r.notices.length).toBe(1);
		expect(r.notices[0]).toContain("U+FFFD");
	});

	it("counts multiple occurrences in one notice", () => {
		const r = analyzeAndFix("ä¸­ and ä¸­ again");
		expect(r.fixed).toBe("ä¸­ and ä¸­ again");
		expect(r.notices.join(" ")).toContain("2 处疑似乱码");
	});
});

describe("analyzeAndFix passthrough", () => {
	it("returns identical text and empty notices when clean", () => {
		const src = "# 标题\n\n- 正常的 markdown 列表\n- 含中文与 emoji ✅";
		const r = analyzeAndFix(src);
		expect(r.fixed).toBe(src);
		expect(r.notices).toEqual([]);
	});
});
