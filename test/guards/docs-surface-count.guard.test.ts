/**
 * 守卫：**注册面文档声明的叶数与槽数必须等于唯一真相源**
 * （pi-onedev#267 第 10 叶 settings；reviewer FAIL `readme-leaf-count-unsynced`，
 * 第 3 轮补 `docs-count-guard-domain-omission` / `docs-count-guard-consumer-list-unpinned`）。
 *
 * 病史：`docs-tool-names` 只校验文档里出现的 `onedev_*` **工具名**属于注册面，
 * 因此 README.md / CONTEXT.md 仍写 "nine tool leaves" / "25 capability slots"
 * 时全门禁照样绿——而同一 diff 里 README.zh-CN.md 已写十个 / 26 槽、README.md 工具表
 * 已新增 `onedev_settings` 行，文档之间自相矛盾。第 2 轮又漏掉同一 diff 同步过
 * 当前总计数的 SPEC.md:31 与 docs/agents/issue-tracker.md:10（`10 叶 / 26 能力槽`
 * 无「个」格式），且消费清单由被测清单自身生成，删一项仍全绿。
 *
 * 唯一真相源（不手写第二份数字）：
 *   - 叶数 = `EXPECTED_ONEDEV_TOOLS.length`（`dist/tool-surface.js`，由 `LEAF_TOOL_NAMES` 派生）；
 *   - 槽数 = `Object.keys(SLOT_TO_LEAF).length`（`src/tool-surface-map.ts`）。
 *
 * 判据纪律：
 *   - 全域扫描：每份文档整篇逐行匹配，无行区间 / 前 N 行 / `break` 哨兵；
 *   - 消费面 census：扫描目标与独立固定路径字面量双向对账，删任一消费项立即红；
 *   - 抽取面非空：每份文档必须抽出 ≥1 个叶数声明与 ≥1 个槽数声明（防空集恒真）；
 *   - 每个声明都必须等于真相源（不接受 "九个" / "nine" 等旧词面）；
 *   - 区分当前总计声明与单叶槽数（`（4 槽）`）及历史序数句（`8 叶` / `第 9 叶`）；
 *   - 负控可判别：往文档注入旧计数必须点名文件:行并报出 9 ≠ 10 / 25 ≠ 26。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS } from "../../dist/tool-surface.js";
import { SLOT_TO_LEAF } from "../../src/tool-surface-map.js";

interface ScannedDoc {
	readonly rel: string;
	readonly text: string;
}

function loadDoc(rel: string): ScannedDoc {
	return { rel, text: readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8") };
}

/** 消费面：实际被扫描的文档清单（与下方独立 census 字面量双向对账）。 */
const SCANNED_DOCS: readonly ScannedDoc[] = [
	"README.md",
	"README.zh-CN.md",
	"CONTEXT.md",
	"SPEC.md",
	"docs/agents/issue-tracker.md",
].map(loadDoc);

/** 独立固定期望路径清单（不由 SCANNED_DOCS 派生）：删任一消费项即 census 红。 */
const EXPECTED_SCANNED_DOC_RELS: readonly string[] = [
	"README.md",
	"README.zh-CN.md",
	"CONTEXT.md",
	"SPEC.md",
	"docs/agents/issue-tracker.md",
];

const EXPECTED_LEAVES = EXPECTED_ONEDEV_TOOLS.length;
const EXPECTED_SLOTS = Object.keys(SLOT_TO_LEAF).length;

/** 英文数词（含连字符的 21..99 形态）。 */
const EN_NUMBER_WORDS: Record<string, number> = {
	zero: 0,
	one: 1,
	two: 2,
	three: 3,
	four: 4,
	five: 5,
	six: 6,
	seven: 7,
	eight: 8,
	nine: 9,
	ten: 10,
	eleven: 11,
	twelve: 12,
	thirteen: 13,
	fourteen: 14,
	fifteen: 15,
	sixteen: 16,
	seventeen: 17,
	eighteen: 18,
	nineteen: 19,
	twenty: 20,
	"twenty-four": 24,
	"twenty-five": 25,
	"twenty-six": 26,
	"twenty-seven": 27,
};

/** 中文数词：支持 零..九十九（如 九 / 十 / 十 / 二十五 / 二十六）。 */
const ZH_DIGITS: Record<string, number> = {
	零: 0,
	一: 1,
	二: 2,
	两: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	七: 7,
	八: 8,
	九: 9,
};

function parseZhNumber(raw: string): number | null {
	if (/^\d+$/.test(raw)) return Number(raw);
	if (raw === "十") return 10;
	const parts = raw.split("十");
	if (parts.length === 2) {
		const tens = parts[0] === "" ? 1 : ZH_DIGITS[parts[0]];
		const ones = parts[1] === "" ? 0 : ZH_DIGITS[parts[1]];
		if (tens === undefined || ones === undefined) return null;
		return tens * 10 + ones;
	}
	if (raw.length === 1 && ZH_DIGITS[raw] !== undefined) return ZH_DIGITS[raw];
	return null;
}

function parseNumber(raw: string): number | null {
	const token = raw.trim();
	if (/^\d+$/.test(token)) return Number(token);
	if (EN_NUMBER_WORDS[token] !== undefined) return EN_NUMBER_WORDS[token];
	return parseZhNumber(token);
}

interface CountClaim {
	readonly doc: string;
	readonly line: number;
	readonly kind: "leaf" | "slot";
	readonly raw: string;
	readonly value: number;
	readonly text: string;
}

/**
 * 叶数声明：英文 `nine tool leaves` / `ten leaves`（可带 `onedev_*`），中文 `十个工具叶` / `十个叶`；
 * 无「个」的总计配对 `10 叶 / 26 能力槽`（不匹配历史 `8 叶` / 序数 `第 9 叶` / 单叶槽数）。
 */
const LEAF_PATTERNS: readonly RegExp[] = [
	/\b([a-z]+(?:-[a-z]+)?|\d+)\s+(?:`onedev_\*`\s+)?tool\s+leaves\b/gi,
	/\b([a-z]+(?:-[a-z]+)?|\d+)\s+leaves\b/gi,
	/([零一二三四五六七八九十百两\d]+)\s*个(?:工具)?叶/gu,
	/([零一二三四五六七八九十百两\d]+)\s*叶\s*\/\s*[零一二三四五六七八九十百两\d]+\s*(?:个)?(?:能力)?槽/gu,
];

/**
 * 槽数声明：英文 `25 capability slots` / `26 slots`，中文 `26 个能力槽` / `25 个槽`；
 * 无「个」的配对总计 `10 叶 / 26 能力槽` 与序数叶后的当前总计 `第 10 叶（26 槽）`。
 */
const SLOT_PATTERNS: readonly RegExp[] = [
	/\b([a-z]+(?:-[a-z]+)?|\d+)\s+(?:capability\s+)?slots\b/gi,
	/([零一二三四五六七八九十百两\d]+)\s*个(?:能力)?槽/gu,
	/[零一二三四五六七八九十百两\d]+\s*叶\s*\/\s*([零一二三四五六七八九十百两\d]+)\s*(?:个)?(?:能力)?槽/gu,
	/第\s*[零一二三四五六七八九十百两\d]+\s*叶\s*[（(]\s*([零一二三四五六七八九十百两\d]+)\s*槽\s*[）)]/gu,
];

function extractClaims(doc: ScannedDoc, kind: "leaf" | "slot"): CountClaim[] {
	const patterns = kind === "leaf" ? LEAF_PATTERNS : SLOT_PATTERNS;
	const claims: CountClaim[] = [];
	const lines = doc.text.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const lineText = lines[i] ?? "";
		for (const pattern of patterns) {
			pattern.lastIndex = 0;
			for (const match of lineText.matchAll(pattern)) {
				const raw = match[1] ?? "";
				const value = parseNumber(raw);
				if (value === null) continue;
				claims.push({ doc: doc.rel, line: i + 1, kind, raw, value, text: lineText.trim() });
			}
		}
	}
	return claims;
}

function findCountViolations(doc: ScannedDoc): string[] {
	const expected = { leaf: EXPECTED_LEAVES, slot: EXPECTED_SLOTS } as const;
	const violations: string[] = [];
	for (const kind of ["leaf", "slot"] as const) {
		for (const claim of extractClaims(doc, kind)) {
			if (claim.value !== expected[kind]) {
				violations.push(
					`${claim.doc}:${claim.line} ${kind} 计数 ${claim.value}（原文「${claim.raw}」）≠ ${expected[kind]}：${claim.text}`
				);
			}
		}
	}
	return violations;
}

describe("guard: 文档声明的叶数/槽数 == 唯一真相源（pi-onedev#267）", () => {
	it("真相源读数：10 叶 / 26 槽（与 #267 票面一致）", () => {
		expect(EXPECTED_ONEDEV_TOOLS).toHaveLength(10);
		expect(EXPECTED_SLOTS).toBe(26);
	});

	it("census：消费面 == 独立固定清单（删任一文档消费项立即红）", () => {
		const actual = SCANNED_DOCS.map((d) => d.rel)
			.slice()
			.sort();
		const expected = [...EXPECTED_SCANNED_DOC_RELS].sort();
		expect(actual).toEqual(expected);
	});

	it.each(EXPECTED_SCANNED_DOC_RELS)(
		"抽取面非空：%s 至少声明 1 次叶数与 1 次槽数（防空集恒真）",
		(rel) => {
			const doc = SCANNED_DOCS.find((d) => d.rel === rel);
			if (!doc) throw new Error(`未登记的扫描目标：${rel}`);
			expect(extractClaims(doc, "leaf").length, `${rel} 无叶数声明`).toBeGreaterThanOrEqual(1);
			expect(extractClaims(doc, "slot").length, `${rel} 无槽数声明`).toBeGreaterThanOrEqual(1);
		}
	);

	it.each(EXPECTED_SCANNED_DOC_RELS)(
		"正向：%s 每个叶数/槽数声明都等于真相源（10 叶 / 26 槽）",
		(rel) => {
			const doc = SCANNED_DOCS.find((d) => d.rel === rel);
			if (!doc) throw new Error(`未登记的扫描目标：${rel}`);
			const v = findCountViolations(doc);
			expect(v, v.join("\n")).toEqual([]);
		}
	);

	it("历史序数句不误报：8 叶 / 第 9 叶不算当前总计，`第 10 叶（26 槽）` 的 26 槽计入", () => {
		const tracker = loadDoc("docs/agents/issue-tracker.md");
		expect(extractClaims(tracker, "leaf").filter((c) => c.line === 12)).toEqual([]);
		const line12Slots = extractClaims(tracker, "slot")
			.filter((c) => c.line === 12)
			.map((c) => c.value);
		expect(line12Slots).toEqual([26]);
	});

	it("单叶槽数不算总计：SPEC 表格 1/4/2 槽与 issue-tracker 节标题 4/2/1 槽不产生槽数声明", () => {
		expect(extractClaims(loadDoc("SPEC.md"), "slot").map((c) => c.value)).toEqual([26]);
		expect(
			extractClaims(loadDoc("docs/agents/issue-tracker.md"), "slot").map((c) => c.value)
		).toEqual([26, 26]);
	});

	it("🔴 反证：README 注入旧叶数 nine tool leaves 必须点名行并报 9 ≠ 10", () => {
		const readme = SCANNED_DOCS.find((d) => d.rel === "README.md");
		if (!readme) throw new Error("缺少 README.md");
		const lines = readme.text.split("\n");
		lines[1] = "**OneDev integration — nine tool leaves.**";
		const v = findCountViolations({ rel: readme.rel, text: lines.join("\n") });
		expect(v.some((x) => x.startsWith("README.md:2 leaf 计数 9"))).toBe(true);
	});

	it("🔴 反证：CONTEXT 注入旧槽数 25 slots 必须点名行并报 25 ≠ 26", () => {
		const ctx = SCANNED_DOCS.find((d) => d.rel === "CONTEXT.md");
		if (!ctx) throw new Error("缺少 CONTEXT.md");
		const v = findCountViolations({
			rel: ctx.rel,
			text: `${ctx.text}\nLegacy note: 25 slots map to nine leaves.\n`,
		});
		expect(v.some((x) => /CONTEXT\.md:\d+ slot 计数 25/.test(x))).toBe(true);
		expect(v.some((x) => /CONTEXT\.md:\d+ leaf 计数 9/.test(x))).toBe(true);
	});

	it("🔴 反证：SPEC:31 注入旧总计 `9 叶 / 25 能力槽` 必须点名 SPEC.md:31 并报 9 ≠ 10、25 ≠ 26", () => {
		const spec = loadDoc("SPEC.md");
		const lines = spec.text.split("\n");
		lines[30] = "## 工具清单（9 叶 / 25 能力槽）";
		const v = findCountViolations({ rel: spec.rel, text: lines.join("\n") });
		expect(v.some((x) => x.startsWith("SPEC.md:31 leaf 计数 9"))).toBe(true);
		expect(v.some((x) => x.startsWith("SPEC.md:31 slot 计数 25"))).toBe(true);
	});

	it("🔴 反证：issue-tracker:10 注入旧总计 `9 叶 / 25 能力槽` 必须点名 docs/agents/issue-tracker.md:10", () => {
		const tracker = loadDoc("docs/agents/issue-tracker.md");
		const lines = tracker.text.split("\n");
		lines[9] = "## Tool surface — 9 叶 / 25 能力槽（唯一注册面）";
		const v = findCountViolations({ rel: tracker.rel, text: lines.join("\n") });
		expect(v.some((x) => x.startsWith("docs/agents/issue-tracker.md:10 leaf 计数 9"))).toBe(true);
		expect(v.some((x) => x.startsWith("docs/agents/issue-tracker.md:10 slot 计数 25"))).toBe(true);
	});

	it("算子精度：单数 leaf / 叶子 与错误码 nine codes 不算叶数声明（不误报）", () => {
		const noise = [
			"| `onedev_frontier` | 1 | open, unassigned, leaf, ... |",
			"| `onedev_frontier` | 1 | 非终态、叶子、无未关闭阻塞依赖 |",
			"| `onedev_plan` | 迭代 / 项目 / 工时 / 审计（4 槽） |",
			"历史：工具面是 **8 叶**；成为第 9 叶",
			"one of nine codes — AUTH, ...",
		].join("\n");
		expect(extractClaims({ rel: "noise.md", text: noise }, "leaf")).toEqual([]);
		expect(extractClaims({ rel: "noise.md", text: noise }, "slot")).toEqual([]);
	});
});
