/**
 * 守卫：**注册面文档**里出现的每一个 `onedev_*` 工具名都必须在 `EXPECTED_ONEDEV_TOOLS`
 * 白名单内。
 *
 * 扫描域（唯一一处列出，扩域就在这里加行）：
 *   - `docs/agents/issue-tracker.md` —— `pi-onedev#93` 立项时的靶文件；
 *   - `README.md` + `SPEC.md` —— `pi-onedev#100` 扩域（README 的 Features/工具表与 SPEC
 *     的「工具清单」原本停在 v1 的 11 工具旧口径）。
 *
 * ---------------------------------------------------------------------------
 * 存在理由（这条守卫要防的具体病史）
 * ---------------------------------------------------------------------------
 * `docs/agents/issue-tracker.md` 是 wayfinder 每个会话开工前按 map Notes **必读**的权威
 * 文件。`pi-onedev#54` 把工具面收敛到 4 个后，文档仍在教 6 个已被删除的名字
 * （`onedev_issues` / `onedev_comments` / `onedev_links` / `onedev_assignees` /
 * `onedev_search` / `onedev_projects`）——**整套门禁全绿**。后果不是"文档过时"，而是每个
 * 新会话从第一份权威文件里学到一套不存在的 API，然后开始伪造调用/绕道 REST（见 `#83`
 * 事故链）。README 是同一病的第二现场：`#93` 只修了 issue-tracker，README/SPEC 继续教
 * 11 个工具，而 README 是**外部读者与 agent 的第一入口**。
 *
 * ## 为什么扩域而不是新增第二条守卫（#100 的硬约束）
 * 两条守卫判同一个不变量必然漂移（白名单/正则/负控任一处放松都会让其中一条假绿）。
 * **单来源**才消得掉这个类——扫描域是数据（`SCANNED_DOCS`），判据只有一份。
 *
 * ## 判据纪律（对齐 APPEND_SYSTEM 的 Q2 / Q5 / Q6）
 *   - **全域扫描（Q2）**：扫描域 = 每份文档的整个正文，逐行 `matchAll`，**没有行区间 / 前 N
 *     行 / `break` 位置哨兵**——域由数据定义，故负控要求注入在**首行与末行**都被抓到。
 *   - **抽取面非空（防空集恒真）**：抽不到任何名字时，成员资格判定会退化成 `[] ⊆ 白名单`
 *     的恒真式；故每份文档单列一条断言要求抽取面 ≥ 白名单大小。
 *   - **覆盖轴逐文档双向**：不止"文档 ⊆ 白名单"，还要"白名单 ⊆ **每一份**文档"——否则悄悄
 *     删掉 README 里一段 `onedev_ready` 教程依旧恒绿。逐文档而非取并集：并集会让"某份文档
 *     整篇掉光工具面"变成静默。
 *   - **负控可判别（C2）**：注入一个已删除的旧名后，守卫必须**红在注入的那一行**且
 *     **点名该名字与该文件**；只断言 `length > 0` 或 `!== undefined` 不算。
 *   - **声明自带哨兵（Q5）**：不扫的文件不是"忘了"，而是 `EXCLUDED_DOCS` 里机器登记的。
 *
 * ## 为什么不放在 `npm run check` 里而放在 vitest
 * 静态守卫在本仓统一走 vitest（同一条 `test` 腿覆盖），避免"加了腿却不进 REQUIRED_LEGS"。
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS } from "../../dist/tool-surface.js";

interface ScannedDoc {
	/** 仓库相对路径（报错文案与断言都用它，保证可直接跳行核对）。 */
	readonly rel: string;
	readonly text: string;
}

function readDoc(rel: string): ScannedDoc {
	return { rel, text: readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8") };
}

/**
 * 扫描域：**注册面必须与之对齐的全部文档**。
 * 扩域 = 在这里加一行（并同步本文件头部的说明）；不要另写一条守卫。
 */
const SCANNED_DOCS: readonly ScannedDoc[] = [
	"docs/agents/issue-tracker.md",
	"README.md",
	"SPEC.md",
].map(readDoc);

/** 按相对路径取已扫描文档（it.each 只带字符串，保持用例名可读）。 */
const DOC_BY_REL = new Map(SCANNED_DOCS.map((d) => [d.rel, d]));
function docOf(rel: string): ScannedDoc {
	const doc = DOC_BY_REL.get(rel);
	if (!doc) throw new Error(`未登记的扫描目标：${rel}`);
	return doc;
}

/**
 * 机器化登记的**非覆盖**文档（Q5：声明必须自带哨兵，不能只以散文躺着）。
 *
 * `docs/agents/onedev.md` 同病（仍含 `onedev_issues` 等旧名），但 `pi-onedev#100` 的硬
 * 边界把它排除在本次改动之外（本票只改 README / SPEC 与扫描域）。它一旦被修复，应当从
 * 这份清单**移入** `SCANNED_DOCS`——下方哨兵钉死"排除清单恰好这 1 份且与扫描域不相交"，
 * 所以悄悄扩大盲区会当场判红。
 */
const EXCLUDED_DOCS: readonly { rel: string; reason: string }[] = [
	{
		rel: "docs/agents/onedev.md",
		reason: "pi-onedev#100 硬边界外（本票只改 README / SPEC + 扫描域），待后续票修复后再纳入扫描",
	},
];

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

interface Violation extends ToolNameHit {
	doc: string;
	reason: string;
}

/** 白名单为空时的哨兵（把"空集恒真"变成一条可判红的显式差异）。 */
const EMPTY_ALLOWED = "<白名单为空：防空集恒真>";

/** 抽出文档里**不在**白名单内的工具名。白名单为空 ⇒ 立即判红而不是恒绿。 */
function findUnknownToolNames(doc: ScannedDoc, allowed: readonly string[]): Violation[] {
	if (allowed.length === 0) {
		return [{ doc: doc.rel, name: EMPTY_ALLOWED, line: 0, text: "", reason: "白名单为空" }];
	}
	const ok = new Set(allowed);
	return scanToolNames(doc.text)
		.filter((h) => !ok.has(h.name))
		.map((h) => ({ ...h, doc: doc.rel, reason: `不在注册面（${allowed.join(" / ")}）` }));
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
		...v.map((x) => `  ${x.doc}:${x.line} \`${x.name}\` —— ${x.reason}\n    该行：${x.text}`),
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

const DOC_RELS = SCANNED_DOCS.map((d) => d.rel);

describe("guard: 文档里的 onedev_* 名字必须在注册面内（pi-onedev#93 / #100 扩域）", () => {
	it("扫描域登记：至少 3 份文档，且 README / SPEC / issue-tracker 都在内", () => {
		expect(DOC_RELS).toEqual(
			expect.arrayContaining(["docs/agents/issue-tracker.md", "README.md", "SPEC.md"])
		);
		expect(SCANNED_DOCS.length).toBe(3);
	});

	it.each(DOC_RELS)("正向：%s 里每一个 onedev_* 都在 EXPECTED_ONEDEV_TOOLS 内", (rel) => {
		const doc = docOf(rel);
		const v = findUnknownToolNames(doc, EXPECTED_ONEDEV_TOOLS);
		expect(v, reportUnknown(v)).toEqual([]);
	});

	it.each(DOC_RELS)("抽取面非空：%s 抽到的名字数 ≥ 白名单大小（防空集恒真）", (rel) => {
		const doc = docOf(rel);
		const hits = scanToolNames(doc.text);
		expect(hits.length, `${rel} 抽取面为空`).toBeGreaterThanOrEqual(EXPECTED_ONEDEV_TOOLS.length);
		// 每个抽到的名字都带可用行号（1-based、落在该文档行范围内）。
		const totalLines = doc.text.split("\n").length;
		for (const h of hits) {
			expect(h.line).toBeGreaterThanOrEqual(1);
			expect(h.line).toBeLessThanOrEqual(totalLines);
		}
	});

	it.each(DOC_RELS)("覆盖轴：4 个工具名全部出现在 %s（白名单 ⊆ 文档，防悄悄删段落）", (rel) => {
		expect(findUndeclaredTools(docOf(rel).text, EXPECTED_ONEDEV_TOOLS)).toEqual([]);
	});

	it("覆盖轴非恒真：空文档必须点名全部 4 个工具缺失", () => {
		expect(findUndeclaredTools("", EXPECTED_ONEDEV_TOOLS)).toEqual([...EXPECTED_ONEDEV_TOOLS]);
	});

	it.each([...STALE_NAMES])("🔴 零存在性哨兵（#100 验收轴 3）：%s 在扫描域内 0 处", (stale) => {
		// 与「白名单成员资格」独立的一条轴：即便将来有人把旧名**加回**白名单，这条仍然判红
		// ——旧名对应的是不存在的能力，不是"暂不允许的名字"。
		const found = SCANNED_DOCS.flatMap((doc) =>
			scanToolNames(doc.text)
				.filter((h) => h.name === stale)
				.map((h) => `${doc.rel}:${h.line} ${h.text}`)
		);
		expect(found, `已删除的工具名 ${stale} 重新出现在文档里：\n${found.join("\n")}`).toEqual([]);
	});

	it("🔴 反证 M0（#100 验收轴 2）：往 README 第 2 行注入 onedev_links 必须点名该行爆红", () => {
		const readme = docOf("README.md");
		const injected: ScannedDoc = {
			rel: readme.rel,
			text: injectLine(readme.text, 2, 'onedev_links({action:"add", source:"a#1", target:"a#2"})'),
		};
		const v = findUnknownToolNames(injected, EXPECTED_ONEDEV_TOOLS);
		expect(v.map((x) => [x.name, x.line])).toEqual([["onedev_links", 2]]);
		expect(reportUnknown(v)).toContain("README.md:2");
	});

	it.each([...STALE_NAMES])(
		"🔴 反证 M1：往 README 注入已删除的 %s 必须红在该行且只红该行",
		(stale) => {
			const readme = docOf("README.md");
			const atLine = 7;
			const v = findUnknownToolNames(
				{
					rel: readme.rel,
					text: injectLine(readme.text, atLine, `用 ${stale}({action:"list"}) 即可`),
				},
				EXPECTED_ONEDEV_TOOLS
			);
			expect(v.map((x) => [x.name, x.line])).toEqual([[stale, atLine]]);
			expect(reportUnknown(v)).toContain(`README.md:${atLine}`);
		}
	);

	it.each(DOC_RELS)("🔴 反证 M1b：注入到 %s 必须报该文件（证明扫描域真是多文件）", (rel) => {
		const doc = docOf(rel);
		const v = findUnknownToolNames(
			{ rel: doc.rel, text: injectLine(doc.text, 5, "偷偷 onedev_search({q:'x'})") },
			EXPECTED_ONEDEV_TOOLS
		);
		expect(v.map((x) => [x.doc, x.name, x.line])).toEqual([[rel, "onedev_search", 5]]);
	});

	it.each(DOC_RELS)("Q2 无位置哨兵：%s 的首行与末行注入都必须被抓到", (rel) => {
		const doc = docOf(rel);
		const last = doc.text.split("\n").length;
		for (const atLine of [1, last]) {
			const v = findUnknownToolNames(
				{ rel: doc.rel, text: injectLine(doc.text, atLine, "尾巴上偷偷写 onedev_search({q:'x'})") },
				EXPECTED_ONEDEV_TOOLS
			);
			expect(
				v.map((x) => [x.name, x.line]),
				`${rel} atLine=${atLine}`
			).toEqual([["onedev_search", atLine]]);
		}
	});

	it("🔴 反证 M2：抹掉某份文档里的 onedev_frontier，覆盖轴必须点名 onedev_frontier", () => {
		const readme = docOf("README.md");
		const stripped = readme.text.split("onedev_frontier").join("readiness-probe");
		expect(
			findUnknownToolNames({ rel: readme.rel, text: stripped }, EXPECTED_ONEDEV_TOOLS)
		).toEqual([]);
		expect(findUndeclaredTools(stripped, EXPECTED_ONEDEV_TOOLS)).toEqual(["onedev_frontier"]);
	});

	it("🔴 反证 M3：白名单被清空时必须判红而不是 [] ⊆ [] 恒绿", () => {
		const v = findUnknownToolNames(docOf("README.md"), []);
		expect(v.map((x) => x.name)).toEqual([EMPTY_ALLOWED]);
	});

	it("算子精度：家族通配 `onedev_*` 与裸 `onedev_` 不算工具名（不误报）", () => {
		expect(scanToolNames("扩展（`onedev_*` 工具）与裸 onedev_ 前缀")).toEqual([]);
		// 但"只给通配、不给具体名"会被覆盖轴抓住，证明上一条不是把抽取面关死。
		expect(findUndeclaredTools("扩展（`onedev_*` 工具）", EXPECTED_ONEDEV_TOOLS)).toEqual([
			...EXPECTED_ONEDEV_TOOLS,
		]);
	});

	it("Q5 非覆盖声明哨兵：排除清单恰好 1 份、与扫描域不相交、文件真实存在", () => {
		expect(EXCLUDED_DOCS.map((d) => d.rel)).toEqual(["docs/agents/onedev.md"]);
		for (const ex of EXCLUDED_DOCS) {
			expect(ex.reason.length).toBeGreaterThan(0);
			expect(DOC_RELS).not.toContain(ex.rel);
			expect(existsSync(new URL(`../../${ex.rel}`, import.meta.url)), `${ex.rel} 不存在`).toBe(
				true
			);
		}
	});
});
