/**
 * 守卫：实例 bootstrap 清单 + 只读校验器（pi-onedev#113，回填 #89 / #97）。
 *
 * ---------------------------------------------------------------------------
 * 这条守卫要防的两类病史
 * ---------------------------------------------------------------------------
 * ① **规格漂移**：`Tags` 的 5 组枚举色、`Blocks` 的 `Blocked By` 是**人手工点出来的**，
 *    唯一记录在两张已关闭的票里（#89 / #97）。bootstrap 产物若被「顺手改得和现状一致」，
 *    下一次在新实例上重建就会悄悄产出另一套枚举/颜色/链接名——而**没有任何测试会红**。
 * ② **文档与脚本各说一套**：清单是 `docs/agents/instance-bootstrap.md`，判据是
 *    `scripts/verify-instance-bootstrap.mjs` 的 `BOOTSTRAP_SPEC`。两边独立编辑 ⇒ 必然漂移
 *    （`#100` 已裁定：同一不变量只能有一个来源，扩域不新建判据）。
 *
 * 故判据分三层：
 *   - `BOOTSTRAP_SPEC` 值本身被钉死（改色值/改枚举/少一个 link 名 ⇒ 红）；
 *   - **真实抓取的快照**（`test/support/instance-bootstrap-snapshot.json`，来自本实例
 *     `GET /~api/...` 三条只读端点）必须 14 条轴全绿，且**恒好 14 条**（轴数被钉死，
 *     删轴/加轴都要显式改断言）；
 *   - 文档规格表与 `BOOTSTRAP_SPEC` **逐项对拍**，且文档不得夹带 REST 写配方。
 *
 * ## 判据纪律（对齐 APPEND_SYSTEM 的 Q2 / Q5 / Q6）
 *   - **域由数据定义（Q2）**：快照扫描是整份 JSON；文档规格表是全文 `matchAll`，
 *     **没有行区间 / 前 N 行哨兵**。
 *   - **防空集恒真**：轴数钉 `14`；规格表抽不到行时 `[] ⊆ []` 会恒绿，故单列一条
 *     「抽出的行数必须等于 5」；fenced 代码块扫描域同理（`≥ 4` 块）。
 *   - **负控可判别（C2）**：每个变异必须红在**点名该轴的 id** 上，逐条 `toEqual` 精确集合，
 *     不用 `length > 0` 兜底。
 *   - **声明自带哨兵（Q5）**：`setup-blocks.mjs` 这种「DB 直写且对称」的遗留脚本
 *     在清单里被机器化点名（`NEGATIVE_NOTES`），不是只以散文躺着。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
	BOOTSTRAP_SPEC,
	assertBootstrap,
	reportBootstrap,
} from "../../scripts/verify-instance-bootstrap.mjs";

const DOC_REL = "docs/agents/instance-bootstrap.md";
const TRACKER_REL = "docs/agents/issue-tracker.md";
const FIXTURE_REL = "test/support/instance-bootstrap-snapshot.json";

const read = (rel: string): string =>
	readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
/** 快照形状（只声明本守卫会触碰的字段；未知字段原样保留，变异才「同形」）。 */
interface Choice {
	value?: string;
	color?: string;
	applicableProjects?: string | null;
}
interface FieldSpec {
	name?: string;
	"@type"?: string;
	allowMultiple?: boolean;
	allowEmpty?: boolean;
	promptUponIssueOpen?: boolean;
	applicableProjects?: string | null;
	defaultValueProvider?: unknown;
	defaultMultiValueProvider?: unknown;
	choiceProvider?: { "@type"?: string; choices?: Choice[] };
}
interface Snapshot {
	fields: Record<string, unknown>;
	links: string[];
	setting: { reconciled: boolean; fieldSpecs: FieldSpec[] };
}

const readJson = (rel: string): unknown => JSON.parse(read(rel));

/** 从本实例真实抓取的只读快照（`fields` / `links` / `setting.{reconciled,fieldSpecs}`）。 */
const REAL_SNAPSHOT = readJson(FIXTURE_REL) as Snapshot;

/** 轴数地板 + 天花板（同一常数：既防删轴，也防悄悄加轴不更新断言）。 */
const AXIS_COUNT = 14;

/** 跑一次断言，返回被点名的失败轴（顺序保持产出顺序）。 */
function failuresOf(snapshot: unknown): string[] {
	return assertBootstrap(snapshot).failures;
}

/** 深拷贝真实快照后原地改一处（模拟真实漂移，不改真实文件）。 */
function mutated(mutate: (snap: Snapshot) => void): Snapshot {
	const snap = structuredClone(REAL_SNAPSHOT);
	mutate(snap);
	return snap;
}

/** 取快照里 `Tags` 的 fieldSpec（变异夹具的入口，避免每条用例重写 find + 空值检查）。 */
function tagsSpec(snap: Snapshot): FieldSpec {
	const found = snap.setting.fieldSpecs.find((f) => f.name === "Tags");
	if (!found) throw new Error("夹具缺少 Tags fieldSpec");
	return found;
}

/** 取 `Tags` 的选项数组（同上，缺就响亮失败而不是静默 undefined）。 */
function tagsChoices(snap: Snapshot): Choice[] {
	const choices = tagsSpec(snap).choiceProvider?.choices;
	if (!Array.isArray(choices)) throw new Error("夹具缺少 Tags 的 choiceProvider.choices");
	return choices;
}

/**
 * 机器化登记的**否定项**（Q5）：清单必须逐条点名这些「别做」的东西，
 * 否则新会话会重犯。missing ⇒ 红并点名缺哪条。
 */
const NEGATIVE_NOTES: readonly { needle: string; why: string }[] = [
	{ needle: "Related", why: "#97 裁定：Related 是对称语义，补 opposite = 伪造方向性" },
	{ needle: "Blocked By", why: "Blocks 的 opposite 名，缺了就回退到「方向被 DSL 抹平」" },
	{
		needle: "setup-blocks.mjs",
		why: "遗留脚本：DB 直写且 o_opposite=NULL（对称），跑它等于打回 #97 前",
	},
	{ needle: "reconciled", why: "全程不得打脏 reconciled" },
];

/** 文档规格表的行：`| \`wayfinder:map\` | \`#1f6feb\` |`。全域 matchAll，无位置哨兵。 */
const SPEC_ROW_RE = /^\|\s*`(wayfinder:[a-z]+)`\s*\|\s*`(#[0-9a-f]{6})`\s*\|\s*$/gm;

function parseDocSpec(text: string): { value: string; color: string }[] {
	return [...text.matchAll(SPEC_ROW_RE)].map((m) => ({ value: m[1], color: m[2] }));
}

/** 抽出全部 fenced 代码块（含语言标记），扫描域即这些块。 */
function parseFences(text: string): { lang: string; body: string }[] {
	return [...text.matchAll(/```([a-zA-Z]*)\n([\s\S]*?)```/g)].map((m) => ({
		lang: m[1],
		body: m[2],
	}));
}

/** fenced 代码块里出现写请求 / 旁路通道的现场（返回 `lang: 命中行`）。 */
const WRITE_PATTERNS: readonly { re: RegExp; why: string }[] = [
	{ re: /\bmethod\s*:\s*["'](POST|PUT|PATCH|DELETE)["']/i, why: "夹带了写方法" },
	{ re: /^\s*curl\b/im, why: "夹带了 curl 调用" },
	{ re: /\b(psql|podman|docker)\b/, why: "夹带了 DB / 容器直写通道" },
];

function findWriteRecipes(fences: { lang: string; body: string }[]): string[] {
	const hits: string[] = [];
	for (const f of fences) {
		for (const p of WRITE_PATTERNS) {
			if (p.re.test(f.body)) hits.push(`${f.lang || "<无标记>"} 代码块：${p.why}`);
		}
	}
	return hits;
}

describe("guard: 实例 bootstrap 清单与只读校验器（pi-onedev#113）", () => {
	it("BOOTSTRAP_SPEC 被钉死：#89 的 5 组枚举色 + #97 的 5 个 link 名", () => {
		expect(Object.isFrozen(BOOTSTRAP_SPEC)).toBe(true);
		expect(Object.isFrozen(BOOTSTRAP_SPEC.choices)).toBe(true);
		expect(BOOTSTRAP_SPEC.fieldName).toBe("Tags");
		expect(BOOTSTRAP_SPEC.choices).toEqual([
			{ value: "wayfinder:map", color: "#1f6feb" },
			{ value: "wayfinder:research", color: "#8250df" },
			{ value: "wayfinder:prototype", color: "#bf8700" },
			{ value: "wayfinder:grilling", color: "#cf222e" },
			{ value: "wayfinder:task", color: "#1a7f37" },
		]);
		expect(BOOTSTRAP_SPEC.linkNames).toEqual([
			"Sub Issues",
			"Parent Issue",
			"Related",
			"Blocks",
			"Blocked By",
		]);
		expect(BOOTSTRAP_SPEC.field).toEqual({
			"@type": "ChoiceField",
			allowMultiple: true,
			allowEmpty: false,
			promptUponIssueOpen: false,
			applicableProjects: null,
		});
	});

	it("真实快照：14 条轴全绿，且轴数恒为 14（防删轴/加轴不更新断言）", () => {
		const result = assertBootstrap(REAL_SNAPSHOT);
		expect(result.failures, reportBootstrap(result)).toEqual([]);
		expect(result.total).toBe(AXIS_COUNT);
		expect(result.lines).toHaveLength(AXIS_COUNT);
		// 每条轴都有 id 前缀（PASS/FAIL 之外，报告要能按 id 定位）
		for (const line of result.lines)
			expect(line).toMatch(/^(PASS|FAIL) A[12][a-g]? |^(PASS|FAIL) B1a? |^(PASS|FAIL) C1 /);
	});

	it("快照夹具同形：三个投影键齐全（fields / links / setting.{reconciled,fieldSpecs}）", () => {
		expect(Object.keys(REAL_SNAPSHOT).sort()).toEqual(["fields", "links", "setting"]);
		const setting = REAL_SNAPSHOT.setting;
		expect(setting.reconciled).toBe(true);
		expect(Array.isArray(setting.fieldSpecs)).toBe(true);
		expect(setting.fieldSpecs.map((f) => f.name)).toEqual([
			"Type",
			"Priority",
			"Assignees",
			"Build",
			"Tags",
		]);
	});

	it("报告措辞：全绿给 PASS(m/m)，判红逐条点名叫失败的轴", () => {
		expect(reportBootstrap(assertBootstrap(REAL_SNAPSHOT)).split("\n").at(-1)).toBe(
			`BOOTSTRAP: PASS (${AXIS_COUNT}/${AXIS_COUNT})`
		);
		const bad = mutated((s) => {
			s.setting.reconciled = false;
		});
		expect(reportBootstrap(assertBootstrap(bad)).split("\n").at(-1)).toBe(
			`BOOTSTRAP: FAIL (${AXIS_COUNT - 1}/${AXIS_COUNT}) ["C1 settings/issue.reconciled=true（未被打脏）"]`
		);
	});

	describe("🔴 变异反证：每处破坏必须红在点名该轴的 id 上（且只红该轴）", () => {
		it("M1 改一个色值 ⇒ 只红 A2e", () => {
			const snap = mutated((s) => {
				tagsChoices(s)[0].color = "#1f6fec";
			});
			expect(failuresOf(snap)).toEqual(["A2e 选项 (value,color) 精确序列相等"]);
		});

		it("M2 选项顺序对调 ⇒ 只红 A2e（顺序敏感，不是集合相等）", () => {
			const snap = mutated((s) => {
				const c = tagsChoices(s);
				const first = c[0];
				const second = c[1];
				c[0] = second;
				c[1] = first;
			});
			expect(failuresOf(snap)).toEqual(["A2e 选项 (value,color) 精确序列相等"]);
		});

		it("M3 把 Hex 误填进第 3 列（applicableProjects）⇒ 只红 A2f（雷区本体）", () => {
			const snap = mutated((s) => {
				tagsChoices(s)[2].applicableProjects = "#bf8700";
			});
			expect(failuresOf(snap)).toEqual([
				"A2f 每个选项 applicableProjects=null（雷区：别写进第三列）",
			]);
		});

		it("M4 promptUponIssueOpen 被改回 true（#89 R4 的 null 位回来）⇒ 只红 A2b", () => {
			const snap = mutated((s) => {
				tagsSpec(s).promptUponIssueOpen = true;
			});
			expect(failuresOf(snap)).toEqual([
				"A2b promptUponIssueOpen=false（关掉 Prompt upon issue open）",
			]);
		});

		it("M5 allowMultiple 掉了 ⇒ 只红 A2a", () => {
			const snap = mutated((s) => {
				tagsSpec(s).allowMultiple = false;
			});
			expect(failuresOf(snap)).toEqual([
				"A2a @type=ChoiceField + allowMultiple=true + allowEmpty=false",
			]);
		});

		it("M6 Blocks 少了 opposite 名 ⇒ 红 B1 + B1a（#97 前状态）", () => {
			const snap = mutated((s) => {
				s.links = s.links.filter((n) => n !== "Blocked By");
			});
			expect(failuresOf(snap)).toEqual([
				"B1 get-valid-issue-links 恰好 5 项",
				"B1a 名字集合精确相等（含 Blocked By；Related 不得多出 opposite）",
			]);
		});

		it("M7 给 Related 补 opposite（#97 否定项）⇒ 红 B1 + B1a，且点名 Related 不在允许集", () => {
			const snap = mutated((s) => {
				s.links = [...s.links, "Related To"];
			});
			const failures = failuresOf(snap);
			expect(failures).toEqual([
				"B1 get-valid-issue-links 恰好 5 项",
				"B1a 名字集合精确相等（含 Blocked By；Related 不得多出 opposite）",
			]);
			expect(reportBootstrap(assertBootstrap(snap))).toContain("Related To");
		});

		it("M8 整份 Tags fieldSpec 被删 ⇒ 红 A2…A2g 共 8 条，A1* 仍绿（面与面对齐）", () => {
			const snap = mutated((s) => {
				s.setting.fieldSpecs = s.setting.fieldSpecs.filter((f) => f.name !== "Tags");
			});
			expect(failuresOf(snap)).toEqual([
				"A2 settings/issue.fieldSpecs 含 Tags",
				"A2a @type=ChoiceField + allowMultiple=true + allowEmpty=false",
				"A2b promptUponIssueOpen=false（关掉 Prompt upon issue open）",
				"A2c applicableProjects=null（不得把选项限定到项目）",
				"A2d choiceProvider=SpecifiedChoices 且恰好 5 个选项",
				"A2e 选项 (value,color) 精确序列相等",
				"A2f 每个选项 applicableProjects=null（雷区：别写进第三列）",
				"A2g 无默认值（defaultValueProvider / defaultMultiValueProvider 均 null）",
			]);
		});

		it("M9 get-valid-issue-fields 里没有 Tags ⇒ 只红 A1/A1a/A1b", () => {
			const snap = mutated((s) => {
				s.fields = { ...s.fields, Tags: undefined };
			});
			expect(failuresOf(snap)).toEqual([
				"A1 get-valid-issue-fields 含 Tags",
				"A1a type=array + uniqueItems + items.type=string",
				"A1b description 逐个点名 5 个枚举（顺序亦然）",
			]);
		});

		it("M10 reconciled 被打脏 ⇒ 只红 C1", () => {
			const snap = mutated((s) => {
				s.setting.reconciled = false;
			});
			expect(failuresOf(snap)).toEqual(["C1 settings/issue.reconciled=true（未被打脏）"]);
		});

		it("M11 description 里少一个枚举 ⇒ 只红 A1b（A2e 不受影响，两面独立）", () => {
			const snap = mutated((s) => {
				s.fields.Tags.description = "Expects one or more of: wayfinder:map, wayfinder:research";
			});
			expect(failuresOf(snap)).toEqual(["A1b description 逐个点名 5 个枚举（顺序亦然）"]);
		});

		it("M12 空快照 ⇒ 14 条轴全部判红（防空集恒真 / 静默跳过）", () => {
			expect(failuresOf({})).toHaveLength(AXIS_COUNT);
		});
	});

	describe("文档对拍：规格表必须与 BOOTSTRAP_SPEC 逐项相等", () => {
		it("规格表抽出行数 = 5（防空集恒真）且与 BOOTSTRAP_SPEC.choices 精确相等", () => {
			const parsed = parseDocSpec(read(DOC_REL));
			expect(parsed).toHaveLength(BOOTSTRAP_SPEC.choices.length);
			expect(parsed).toEqual(
				BOOTSTRAP_SPEC.choices.map((c) => ({ value: c.value, color: c.color }))
			);
		});

		it("🔴 反证：改文档里的一个色值必须判红并点名（文档不漂移）", () => {
			const text = read(DOC_REL).replace("`#bf8700`", "`#bf8701`");
			const parsed = parseDocSpec(text);
			expect(parsed).not.toEqual(
				BOOTSTRAP_SPEC.choices.map((c) => ({ value: c.value, color: c.color }))
			);
			expect(parsed.map((p) => p.color)).toContain("#bf8701");
		});

		it("文档点名三条只读端点（三个回读面，缺一不可）", () => {
			const text = read(DOC_REL);
			for (const endpoint of [
				"/~api/tod/get-valid-issue-fields",
				"/~api/tod/get-valid-issue-links",
				"/~api/settings/issue",
			]) {
				expect(text, `缺少端点 ${endpoint}`).toContain(endpoint);
			}
		});

		it("文档与脚本互相指路（清单指向校验器，避免两份判据）", () => {
			expect(read(DOC_REL)).toContain("scripts/verify-instance-bootstrap.mjs");
		});

		it("文档记录实测判词（预期的 `BOOTSTRAP: PASS (14/14)`）", () => {
			expect(read(DOC_REL)).toContain(`BOOTSTRAP: PASS (${AXIS_COUNT}/${AXIS_COUNT})`);
		});

		it.each(NEGATIVE_NOTES)("Q5 否定项在文档里被机器化点名：$needle（$why）", ({ needle }) => {
			expect(read(DOC_REL)).toContain(needle);
		});
	});

	describe("零存在性哨兵：清单里不得夹带任何写通道", () => {
		it("fenced 代码块扫描域非空（≥ 4 块，否则哨兵恒真）", () => {
			const fences = parseFences(read(DOC_REL));
			expect(fences.length).toBeGreaterThanOrEqual(4);
			// 取快照片段与 CLI 调用必须在场，证明扫描域覆盖的是真实步骤而非空壳。
			expect(fences.some((f) => f.body.includes('credentials: "same-origin"'))).toBe(true);
			expect(fences.some((f) => f.body.includes("verify-instance-bootstrap.mjs"))).toBe(true);
		});

		it("🔴 全域扫描：0 处写方法 / curl / DB 直写（扫的是全部 fenced 块，无位置哨兵）", () => {
			const hits = findWriteRecipes(parseFences(read(DOC_REL)));
			expect(hits, `清单里出现了写通道：\n${hits.join("\n")}`).toEqual([]);
		});

		it("🔴 反证：注入一个 POST 配方必须被抓到并点名（扫描域真有判别力）", () => {
			const text = `${read(DOC_REL)}\n\`\`\`js\nfetch("/~api/settings/issue", { method: "POST", body: "{}" });\n\`\`\`\n`;
			const hits = findWriteRecipes(parseFences(text));
			expect(hits).toEqual(["js 代码块：夹带了写方法"]);
		});

		it("🔴 反证：注入 curl / psql 配方同样被抓到", () => {
			expect(findWriteRecipes(parseFences("```bash\ncurl -X PUT /x\n```\n"))).toEqual([
				"bash 代码块：夹带了 curl 调用",
			]);
			expect(
				findWriteRecipes(parseFences("```bash\npodman exec pg psql -c 'insert 1'\n```\n"))
			).toEqual(["bash 代码块：夹带了 DB / 容器直写通道"]);
		});
	});

	it("手册挂载：issue-tracker.md 必须指向本清单（否则新会话找不到它）", () => {
		expect(read(TRACKER_REL)).toContain("instance-bootstrap.md");
		// 且手册不得再把 setup-blocks.mjs 当作 Blocks 的 provision 正道
		expect(read(TRACKER_REL)).not.toContain(
			"Provision Blocks spec (idempotent): `node scripts/setup-blocks.mjs`"
		);
	});
});
