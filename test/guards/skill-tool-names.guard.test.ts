/**
 * 守卫：**技能教学面**（`skills/pi-onedev/**`）里的 `onedev_*` 名字必须在注册面内
 * （pi-onedev#214 扩域；判据承接 `docs-tool-names.guard` 的同一不变量）。
 *
 * ---------------------------------------------------------------------------
 * 为什么要多这一份（#214 实测病史）
 * ---------------------------------------------------------------------------
 * `#214` 把 `onedev_act` 硬切成 5 叶、`onedev_ready` 硬改名 `onedev_frontier` 之后，
 * `docs-tool-names` 的三份扫描域（README / SPEC / issue-tracker）都被同步了，**但
 * `skills/pi-onedev/SKILL.md` 的速查表不在任何扫描域**：表里仍躺着 `onedev_ready` /
 * `onedev_act` 两行死名，而 8 叶里 6 个新叶一个都没列。后果不是"文档过时"——SKILL 是
 * 模型开工前按需读的**教学面**（表头自己写着"新增/改名工具时必须同步本表"），教出来的
 * 是调用即报 `unknown tool` 的名字，与 `#83` / `#93` 同一病史。
 *
 * ## 判据域（`skills/pi-onedev/**` 全量，不是清单子集）
 * 域由**目录枚举**（递归 `readdirSync`）得出，再与手写数据 `EXPECTED_SKILL_DOCS` **双向对账**：
 *   - 少枚举（新加 .md 却没登记）⇒ 红在"域登记"轴；
 *   - 多登记（登记了不存在的文件）⇒ 同样红（`existsSync` + 集合相等）。
 * 于是"扩域"这件事只能靠改数据，不能靠"忘了扫描"。
 *
 * ## 豁免只有一种合法形式：显式债务（两条路都能打红）
 * `references/protocols.md` 曾因 `#217` 的逐字字节冻结（1078 B ±0）挂着一条
 * `onedev_act` 债务；`pi-onedev#201` 全景审查 B1 回修把规矩面两处同文一起改成
 * `onedev_issue(action:"claim")`（字节账重钉 1080 B）后，**债务已清零**（`DECLARED_DEBT`
 * 现为空表，判据要求它为空）。机制保留，机器登记 `文件 + 旧名 + 票号 + 触发条件 + 写入日`：
 *   - **命中未记** ⇒ 成员资格轴红（债务只许覆盖登记过的名字，不外溢成整文件豁免）；
 *   - **记了但没命中**（stale-debt）⇒ 债务轴红（豁免会静默烂成永久免检）。
 * 禁"路径硬忽略"：`protocols.md` 照样在扫描域里，只是名字必须真的在注册面内。
 *
 * ## 抽取面
 * `scanToolNames` / `injectLine` 与 `docs-tool-names` 共用 `test/support/tool-name-scan.ts`
 * ——同一个不变量只有一份算子，否则两条守卫会各自漂移（`#100` 的硬约束）。
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS } from "../../dist/tool-surface.js";
import {
	type ToolNameHit,
	formatHits,
	injectLine,
	scanToolNames,
} from "../support/tool-name-scan.js";

const SKILLS_ROOT = "skills/pi-onedev";

function abs(rel: string): URL {
	return new URL(`../../${rel}`, import.meta.url);
}

/** 递归枚举域内**全部** `.md`（域 = 目录事实，不是手写清单）。 */
function enumerateSkillDocs(): string[] {
	const root = fileURLToPath(abs(SKILLS_ROOT));
	return (readdirSync(root, { recursive: true }) as string[])
		.filter((p) => p.endsWith(".md"))
		.map((p) => `${SKILLS_ROOT}/${p.split("\\").join("/")}`)
		.sort();
}

interface SkillDoc {
	rel: string;
	text: string;
}

/** 手写域登记（与目录枚举双向对账；扩域＝改这里一行）。 */
const EXPECTED_SKILL_DOCS = [
	"skills/pi-onedev/SKILL.md",
	"skills/pi-onedev/references/codemode-recipes.md",
	"skills/pi-onedev/references/issue-tree.md",
	"skills/pi-onedev/references/protocols.md",
] as const;

/** 显式债务的形状（唯一合法豁免形式）。每条必须能被两条路打红：命中未记 ⇒ 红；记了没命中 ⇒ 红。 */
interface DeclaredDebt {
	rel: string;
	names: readonly string[];
	ticket: string;
	trigger: string;
	since: string;
}

/**
 * 显式债务：**已清零**（pi-onedev#201 回修 B1 清偿了唯一一条 protocols.md 的 `onedev_act`）。
 * 保留空表：判据要求它为空，想再豁免名字必须显式登记并给票号/触发条件/日期。
 */
const DECLARED_DEBT: readonly DeclaredDebt[] = [];

const DOCS: readonly SkillDoc[] = EXPECTED_SKILL_DOCS.map((rel) => ({
	rel,
	text: readFileSync(abs(rel), "utf8"),
}));
const DOC_BY_REL = new Map(DOCS.map((d) => [d.rel, d]));
function docOf(rel: string): SkillDoc {
	const doc = DOC_BY_REL.get(rel);
	if (!doc) throw new Error(`未登记的扫描目标：${rel}`);
	return doc;
}

/** 该文档允许出现的名字 = 注册面 ∪ 登记到**这份文件**的债务名。 */
function allowedFor(rel: string): string[] {
	const debt = DECLARED_DEBT.filter((d) => d.rel === rel).flatMap((d) => [...d.names]);
	return [...EXPECTED_ONEDEV_TOOLS, ...debt];
}

interface Violation extends ToolNameHit {
	doc: string;
	reason: string;
}

function findUnknown(doc: SkillDoc, allowed: readonly string[]): Violation[] {
	const ok = new Set(allowed);
	return scanToolNames(doc.text)
		.filter((h) => !ok.has(h.name))
		.map((h) => ({
			...h,
			doc: doc.rel,
			reason: `不在注册面（${EXPECTED_ONEDEV_TOOLS.join(" / ")}）且未登记债务`,
		}));
}

/**
 * 债务过期判定（纯函数：反证用注入文本/合成债务走**同一条**判据，不让"抹掉后确实没了"
 * 自己证明自己）。债务表作为参数传入 —— 真实表清零后，反证仍能驱动同一条判据。
 */
function staleDebt(
	docs: readonly SkillDoc[],
	debts: readonly DeclaredDebt[] = DECLARED_DEBT
): string[] {
	const out: string[] = [];
	for (const d of debts) {
		const doc = docs.find((x) => x.rel === d.rel);
		if (doc === undefined) {
			out.push(`${d.rel}（登记文件缺失）`);
			continue;
		}
		const hits = scanToolNames(doc.text).filter((h) => d.names.includes(h.name));
		if (hits.length === 0) out.push(`${d.rel}: ${d.names.join(" / ")}`);
	}
	return out;
}

function report(v: readonly Violation[]): string {
	return formatHits("工具名不在注册面且未登记债务", v);
}

/** 速查表首列的实名集合（`ts_extension verify skill.surface` 的同一识别面）。 */
function tableToolNames(text: string): string[] {
	const names: string[] = [];
	for (const line of text.split("\n")) {
		const m = /^\|\s*`(onedev_[a-z][a-z0-9_]*)`\s*\|\s*tool\s*\|/.exec(line);
		if (m) names.push(m[1]);
	}
	return names;
}

describe("域登记：skills/pi-onedev/** 全量 .md 与手写清单双向对账", () => {
	it("目录枚举 == EXPECTED_SKILL_DOCS（不多不少，顺序无关）", () => {
		expect(enumerateSkillDocs()).toEqual([...EXPECTED_SKILL_DOCS].sort());
	});

	it("每份登记文件真实可读且非空（登记了不存在的文件也要红）", () => {
		for (const rel of EXPECTED_SKILL_DOCS) {
			expect(docOf(rel).text.length, `${rel} 为空`).toBeGreaterThan(0);
		}
	});

	it("债务登记形状：空表（已清偿）+ 登记项若存在则 rel 在域内、票号/触发条件/日期非空", () => {
		expect(DECLARED_DEBT).toEqual([]);
		for (const d of DECLARED_DEBT) {
			expect([...EXPECTED_SKILL_DOCS]).toContain(d.rel);
			expect(d.ticket.length).toBeGreaterThan(0);
			expect(d.trigger.length).toBeGreaterThan(0);
			expect(d.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			for (const n of d.names) expect([...EXPECTED_ONEDEV_TOOLS]).not.toContain(n);
		}
	});
});

describe("成员资格：技能面里每个 onedev_* 都在注册面内（债务之外零命中）", () => {
	it.each(EXPECTED_SKILL_DOCS.map((r) => r as string))("%s 无未登记旧名", (rel) => {
		const v = findUnknown(docOf(rel), allowedFor(rel));
		expect(v, report(v)).toEqual([]);
	});

	it.each(EXPECTED_SKILL_DOCS.map((r) => r as string))("%s 抽取面非空（防空集恒真）", (rel) => {
		expect(scanToolNames(docOf(rel).text).length).toBeGreaterThan(0);
	});
});

describe("速查表：首列实名 == 注册面 9 叶（多列=幻影、少列=缺项）", () => {
	it("SKILL.md 表的工具名集合逐位等于 EXPECTED_ONEDEV_TOOLS", () => {
		expect(tableToolNames(docOf("skills/pi-onedev/SKILL.md").text)).toEqual([
			...EXPECTED_ONEDEV_TOOLS,
		]);
	});

	it("SKILL.md 覆盖轴：9 个叶名全部出现在正文（防悄悄删行只剩表头）", () => {
		const seen = new Set(scanToolNames(docOf("skills/pi-onedev/SKILL.md").text).map((h) => h.name));
		expect([...EXPECTED_ONEDEV_TOOLS].filter((n) => !seen.has(n))).toEqual([]);
	});
});

describe("债务防腐烂：记了但没命中 ⇒ 红（豁免不许静默变成永久免检）", () => {
	it("真实域上零条过期债务", () => {
		expect(staleDebt(DOCS)).toEqual([]);
	});

	it("stale-debt 可判别：登记了但文本里没有该名字 ⇒ 该条进清单（合成债务，不靠真实挂账）", () => {
		const synthetic: DeclaredDebt[] = [
			{
				rel: "skills/pi-onedev/SKILL.md",
				names: ["onedev_act"],
				ticket: "synthetic#1",
				trigger: "synthetic",
				since: "2026-12-13",
			},
		];
		// SKILL.md 里确实没有 onedev_act（#214 已清）⇒ 合成债务必然过期，判据必须点名。
		expect(staleDebt(DOCS, synthetic)).toEqual(["skills/pi-onedev/SKILL.md: onedev_act"]);
	});

	it("登记文件整体缺失也照样过期（不是静默跳过）", () => {
		const synthetic: DeclaredDebt[] = [
			{
				rel: "skills/pi-onedev/references/protocols.md",
				names: ["onedev_act"],
				ticket: "synthetic#2",
				trigger: "synthetic",
				since: "2026-12-13",
			},
		];
		expect(
			staleDebt(
				DOCS.filter((d) => d.rel !== "skills/pi-onedev/references/protocols.md"),
				synthetic
			)
		).toEqual(["skills/pi-onedev/references/protocols.md（登记文件缺失）"]);
	});
});

describe("负控（守卫真的在拦，不是空扫）", () => {
	it("往 SKILL.md 首行注入 onedev_act ⇒ 红在该行并点名文件", () => {
		const doc = docOf("skills/pi-onedev/SKILL.md");
		const v = findUnknown(
			{ rel: doc.rel, text: injectLine(doc.text, 1, '旧教法：onedev_act({action:"builds"})') },
			allowedFor(doc.rel)
		);
		expect(v.map((x) => [x.doc, x.name, x.line])).toEqual([
			["skills/pi-onedev/SKILL.md", "onedev_act", 1],
		]);
		expect(report(v)).toContain("SKILL.md:1");
	});

	it("往 SKILL.md 表里加一行幻影工具 ⇒ 速查表集合轴红（成员轴与表轴互不代偿）", () => {
		const text = docOf("skills/pi-onedev/SKILL.md").text;
		const injected = injectLine(text, 3, "| `onedev_agent` | tool | 幻影入口 |");
		expect(tableToolNames(injected)).not.toEqual([...EXPECTED_ONEDEV_TOOLS]);
		expect(
			findUnknown(
				{ rel: "skills/pi-onedev/SKILL.md", text: injected },
				allowedFor("skills/pi-onedev/SKILL.md")
			).map((x) => x.name)
		).toEqual(["onedev_agent"]);
	});

	it("往 issue-tree.md 注入 onedev_ready ⇒ 红在该行（改名后的死名一个都不许回来）", () => {
		const doc = docOf("skills/pi-onedev/references/issue-tree.md");
		const v = findUnknown(
			{ rel: doc.rel, text: injectLine(doc.text, 5, "前沿探针 onedev_ready({mapRef:'a#1'})") },
			allowedFor(doc.rel)
		);
		expect(v.map((x) => [x.name, x.line])).toEqual([["onedev_ready", 5]]);
	});

	it("债务不外溢：往 protocols.md 注入 onedev_ready ⇒ 照样红（债务只覆盖登记过的名字）", () => {
		const doc = docOf("skills/pi-onedev/references/protocols.md");
		const v = findUnknown(
			{ rel: doc.rel, text: injectLine(doc.text, 5, "顺手提一句 onedev_ready") },
			allowedFor(doc.rel)
		);
		expect(v.map((x) => [x.name, x.line])).toEqual([["onedev_ready", 5]]);
	});
});
