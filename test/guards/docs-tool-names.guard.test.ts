/**
 * 守卫：`docs/agents/issue-tracker.md` 里出现的**每一个** `onedev_*` 工具名都必须在
 * `EXPECTED_ONEDEV_TOOLS` 白名单内（pi-onedev#93）。
 *
 * ---------------------------------------------------------------------------
 * 存在理由（这条守卫要防的具体病史）
 * ---------------------------------------------------------------------------
 * 该文件是 wayfinder 每个会话开工前按 map Notes **必读**的权威文件。pi-onedev#54 把
 * 工具面收敛到 4 个后，文档仍在教 6 个已被删除的名字（`onedev_issues` /
 * `onedev_comments` / `onedev_links` / `onedev_assignees` / `onedev_search` /
 * `onedev_projects`）——**整套门禁全绿**。后果不是"文档过时"，而是每个新会话从第一份
 * 权威文件里学到一套不存在的 API，然后开始伪造调用/绕道 REST（见 #83 事故链）。
 *
 * 文档没法用类型系统约束，所以唯一的机器判据就是：**出现的名字必须属于注册面**。
 * 单写这一条不做"文本包含"式弱断言（`toContain("onedev_issue")` 那种改了别的行照样绿）：
 * 判据是**全量抽取 + 白名单成员资格**，失败时**点名文件:行 + 该行原文**。
 *
 * ## 判据纪律（对齐 APPEND_SYSTEM 的 Q2 / Q5 / Q6）
 *   - **全域扫描（Q2）**：扫描域 = 整个文档，逐行 `matchAll`，**没有行区间 / 前 N 行 /
 *     `break` 位置哨兵**。域由数据（"文档里所有 onedev_* 记号"）定义，不由位置定义。
 *   - **抽取面非空（防空集恒真）**：抽不到任何名字时，成员资格判定会退化成 `[] ⊆ 白名单`
 *     的恒真式；故单列一条断言要求抽取面 ≥ 白名单大小。
 *   - **覆盖轴双向**：不止"文档 ⊆ 白名单"，还要"白名单 ⊆ 文档"——否则悄悄删掉一段
 *     `onedev_act` 教程同样是失真，而单向判定对它恒绿。
 *   - **负控可判别（C2）**：注入一个已删除的旧名后，守卫必须**红在注入的那一行**且
 *     **点名该名字**；只断言 `length > 0` 或 `!== undefined` 不算。
 *
 * ## 为什么不放在 `npm run check` 里而放在 vitest
 * 本仓的尺寸门禁/门禁接线守卫都走 vitest（`test/guards/*.guard.test.ts`），同一条
 * `test` 腿覆盖全部静态守卫，避免再加一条腿却不加 `REQUIRED_LEGS` 的"定义了不接线"形态。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS } from "../../dist/tool-surface.js";

const DOC_REL = "docs/agents/issue-tracker.md";
const DOC = readFileSync(new URL("../../docs/agents/issue-tracker.md", import.meta.url), "utf8");

/**
 * 文档里一次 `onedev_*` 记号出现的现场。
 * `line` 是 1-based 行号（报错要能直接跳到那一行）。
 */
interface ToolNameHit {
	name: string;
	line: number;
	text: string;
}

/**
 * `onedev_` 后必须紧跟**小写字母**：于是 `onedev_*`（家族通配）与裸 `onedev_` 不算名字。
 * 这不是漏扫——`onedev_*` 是文档里对"整族工具"的合法提法，把它算成名字必然误报；
 * 但"只写通配不给具体名"会被覆盖轴抓住（见下方反证 M6）。
 */
const TOOL_NAME_RE = /\bonedev_[a-z][a-z0-9_]*/g;

/** 全量抽取：逐行、全文件、无位置哨兵。 */
function scanToolNames(text: string): ToolNameHit[] {
	const hits: ToolNameHit[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const lineText = lines[i];
		for (const m of lineText.matchAll(TOOL_NAME_RE)) {
			hits.push({ name: m[0], line: i + 1, text: lineText.trim() });
		}
	}
	return hits;
}

interface Violation {
	name: string;
	line: number;
	text: string;
	reason: string;
}

/** 白名单为空时的哨兵（把"空集恒真"变成一条可判红的显式差异）。 */
const EMPTY_ALLOWED = "<白名单为空：防空集恒真>";

/** 抽出文档里**不在**白名单内的工具名。白名单为空 ⇒ 立即判红而不是恒绿。 */
function findUnknownToolNames(text: string, allowed: readonly string[]): Violation[] {
	if (allowed.length === 0) {
		return [{ name: EMPTY_ALLOWED, line: 0, text: "", reason: "白名单为空" }];
	}
	const ok = new Set(allowed);
	return scanToolNames(text)
		.filter((h) => !ok.has(h.name))
		.map((h) => ({ ...h, reason: `不在注册面（${allowed.join(" / ")}）` }));
}

/** 白名单里**没有在文档中出现**的工具名。空文档 ⇒ 全部缺失（不恒真）。 */
function findUndeclaredTools(text: string, allowed: readonly string[]): string[] {
	const seen = new Set(scanToolNames(text).map((h) => h.name));
	return allowed.filter((n) => !seen.has(n));
}

/** 失败信息：文件:行 + 名字 + 该行原文（reviewer 可直接跳行核对）。 */
function reportUnknown(v: Violation[]): string {
	if (v.length === 0) return "";
	return [
		`${v.length} 处工具名不在 EXPECTED_ONEDEV_TOOLS 白名单内：`,
		...v.map((x) => `  ${DOC_REL}:${x.line} \`${x.name}\` —— ${x.reason}\n    该行：${x.text}`),
	].join("\n");
}

/** 在 1-based `atLine` 之前插入一行，返回新文本（模拟真实漂移，不改真实文件）。 */
function injectLine(text: string, atLine: number, lineText: string): string {
	const lines = text.split("\n");
	lines.splice(atLine - 1, 0, lineText);
	return lines.join("\n");
}

/** pi-onedev#54 删掉、但曾在文档里被当作 API 教学的 6 个名字（含复数口误）。 */
const STALE_NAMES = [
	"onedev_issues",
	"onedev_comments",
	"onedev_links",
	"onedev_assignees",
	"onedev_search",
	"onedev_projects",
] as const;

describe("guard: 文档里的 onedev_* 名字必须在注册面内（pi-onedev#93）", () => {
	it("正向：文档里每一个 onedev_* 都在 EXPECTED_ONEDEV_TOOLS 内（全域扫描）", () => {
		const v = findUnknownToolNames(DOC, EXPECTED_ONEDEV_TOOLS);
		expect(v, reportUnknown(v)).toEqual([]);
	});

	it("抽取面非空（防空集恒真：抽不到名字时上一条会退化成空集恒真）", () => {
		const hits = scanToolNames(DOC);
		expect(hits.length).toBeGreaterThanOrEqual(EXPECTED_ONEDEV_TOOLS.length);
		// 每个抽到的名字都带可用行号（1-based、落在文档行范围内）。
		const totalLines = DOC.split("\n").length;
		for (const h of hits) {
			expect(h.line).toBeGreaterThanOrEqual(1);
			expect(h.line).toBeLessThanOrEqual(totalLines);
		}
	});

	it("覆盖轴：4 个工具名全部在文档中出现（白名单 ⊆ 文档，防悄悄删段落）", () => {
		expect(findUndeclaredTools(DOC, EXPECTED_ONEDEV_TOOLS)).toEqual([]);
	});

	it("覆盖轴非恒真：空文档必须点名全部 4 个工具缺失", () => {
		expect(findUndeclaredTools("", EXPECTED_ONEDEV_TOOLS)).toEqual([...EXPECTED_ONEDEV_TOOLS]);
	});

	it("🔴 反证 M0：往真实文档第 2 行注入 onedev_links 必须点名该行爆红", () => {
		const injected = injectLine(DOC, 2, 'onedev_links({action:"add", source:"a#1", target:"a#2"})');
		const v = findUnknownToolNames(injected, EXPECTED_ONEDEV_TOOLS);
		expect(v.map((x) => [x.name, x.line])).toEqual([["onedev_links", 2]]);
		expect(reportUnknown(v)).toContain(`${DOC_REL}:2`);
	});

	it.each([...STALE_NAMES])("🔴 反证 M1：注入已删除的 %s 必须红在该行且只红该行", (stale) => {
		const atLine = 7;
		const injected = injectLine(DOC, atLine, `用 ${stale}({action:"list"}) 即可`);
		const v = findUnknownToolNames(injected, EXPECTED_ONEDEV_TOOLS);
		expect(v.map((x) => [x.name, x.line])).toEqual([[stale, atLine]]);
	});

	it("Q2 无位置哨兵：注入在文档首行与末行都必须被抓到（域由数据定义，不由位置）", () => {
		const last = DOC.split("\n").length;
		for (const atLine of [1, last]) {
			const injected = injectLine(DOC, atLine, "尾巴上偷偷写 onedev_search({q:'x'})");
			const v = findUnknownToolNames(injected, EXPECTED_ONEDEV_TOOLS);
			expect(
				v.map((x) => [x.name, x.line]),
				`atLine=${atLine}`
			).toEqual([["onedev_search", atLine]]);
		}
	});

	it("🔴 反证 M2：把文档里的 onedev_ready 全部抹掉，覆盖轴必须点名 onedev_ready", () => {
		const stripped = DOC.split("onedev_ready").join("readiness-probe");
		expect(findUnknownToolNames(stripped, EXPECTED_ONEDEV_TOOLS)).toEqual([]);
		expect(findUndeclaredTools(stripped, EXPECTED_ONEDEV_TOOLS)).toEqual(["onedev_ready"]);
	});

	it("🔴 反证 M3：白名单被清空时必须判红而不是 [] ⊆ [] 恒绿", () => {
		const v = findUnknownToolNames(DOC, []);
		expect(v.map((x) => x.name)).toEqual([EMPTY_ALLOWED]);
	});

	it("算子精度：家族通配 `onedev_*` 与裸 `onedev_` 不算工具名（不误报）", () => {
		expect(scanToolNames("扩展（`onedev_*` 工具）与裸 onedev_ 前缀")).toEqual([]);
		// 但"只给通配、不给具体名"会被覆盖轴抓住，证明上一条不是把抽取面关死。
		expect(findUndeclaredTools("扩展（`onedev_*` 工具）", EXPECTED_ONEDEV_TOOLS)).toEqual([
			...EXPECTED_ONEDEV_TOOLS,
		]);
	});
});
