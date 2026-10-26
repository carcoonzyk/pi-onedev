/**
 * 守卫：实例 bootstrap 清单 + 只读校验器（pi-onedev#113 → #155）。
 *
 * ---------------------------------------------------------------------------
 * 这条守卫要防的两类病史
 * ---------------------------------------------------------------------------
 * ① **规格漂移**：`Blocks` 的 `Blocked By` 是**人手工点出来的**，唯一记录在已关闭的票里
 *    （#97）。bootstrap 产物若被「顺手改得和现状一致」，下一次在新实例上重建就会悄悄产出
 *    另一套链接名——而**没有任何测试会红**。
 * ② **文档与脚本各说一套**：清单是 `docs/agents/instance-bootstrap.md`，判据是
 *    `scripts/verify-instance-bootstrap.mjs` 的 `BOOTSTRAP_SPEC`。两边独立编辑 ⇒ 必然漂移
 *    （`#100` 已裁定：同一不变量只能有一个来源，扩域不新建判据）。
 *
 * pi-onedev#155：旧的复合标签字段（`wayfinder:*` 枚举）已整体退役 ⇒ 本清单的字段侧轴
 * （A1/A1a/A1b/A2…A2g）**整组删除**，只剩 link 侧（B1/B1a）+ 未打脏（C1）三条。
 * 字段「不得回来」由 `test/guards/tags-retirement.guard.test.ts` 独立钉死，不在本文件。
 *
 * ## 判据纪律（对齐 APPEND_SYSTEM 的 Q2 / Q5 / Q6）
 *   - **域由数据定义（Q2）**：文档 link 表是全文 `matchAll`，**没有行区间 / 前 N 行哨兵**。
 *   - **防空集恒真**：轴数钉 `3`；link 表抽不到行时 `[] ⊆ []` 会恒绿，故单列一条
 *     「抽出的行数必须等于 3」；fenced 代码块扫描域同理（`≥ 4` 块）。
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
interface FieldSpec {
	name?: string;
}
interface Snapshot {
	fields: Record<string, unknown>;
	links: string[];
	setting: { reconciled: boolean; fieldSpecs: FieldSpec[] };
}

const readJson = (rel: string): unknown => JSON.parse(read(rel));

/** 从本实例真实抓取的只读快照（`fields` / `links` / `setting.{reconciled,fieldSpecs}`）。 */
const REAL_SNAPSHOT = readJson(FIXTURE_REL) as Snapshot;

/**
 * 轴数地板 + 天花板（同一常数：既防删轴，也防悄悄加轴不更新断言）。
 * 4 条 = `B1` / `B1a` / `C1` / `D1`（`D1` 是 pi-onedev#154 的潜伏缺陷触发器）。
 */
const AXIS_COUNT = 4;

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

/** 文档 link 表的行：` | Blocks | Blocked By |`。全域 matchAll，无位置哨兵。 */
const LINK_ROW_RE = /^\s*\|\s*([A-Za-z ]+?)\s*\|\s*([A-Za-z ]+?)\s*\|\s*$/gm;

function parseDocLinkRows(text: string): { name: string; opposite: string }[] {
	return [...text.matchAll(LINK_ROW_RE)].map((m) => ({ name: m[1], opposite: m[2] }));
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

describe("guard: 实例 bootstrap 清单与只读校验器（pi-onedev#113 / #155）", () => {
	it("BOOTSTRAP_SPEC 被钉死：#97 的 5 个 link 名（字段侧已随 #155 退役）", () => {
		expect(Object.isFrozen(BOOTSTRAP_SPEC)).toBe(true);
		expect(BOOTSTRAP_SPEC.linkNames).toEqual([
			"Sub Issues",
			"Parent Issue",
			"Related",
			"Blocks",
			"Blocked By",
		]);
		// 字段侧不得回来：规格对象里不再有任何字段/provision 键。
		expect(Object.keys(BOOTSTRAP_SPEC)).toEqual(["linkNames"]);
	});

	it("真实快照：4 条轴全绿，且轴数恒为 4（防删轴/加轴不更新断言）", () => {
		const result = assertBootstrap(REAL_SNAPSHOT);
		expect(result.failures, reportBootstrap(result)).toEqual([]);
		expect(result.total).toBe(AXIS_COUNT);
		expect(result.lines).toHaveLength(AXIS_COUNT);
		// 每条轴都有 id 前缀（PASS/FAIL 之外，报告要能按 id 定位）
		for (const line of result.lines) {
			expect(line).toMatch(/^(PASS|FAIL) (B1a?|C1|D1) /);
		}
	});

	it("快照夹具同形：三个投影键齐全（fields / links / setting.{reconciled,fieldSpecs}）", () => {
		expect(Object.keys(REAL_SNAPSHOT).sort()).toEqual(["fields", "links", "setting"]);
		const setting = REAL_SNAPSHOT.setting;
		expect(setting.reconciled).toBe(true);
		expect(Array.isArray(setting.fieldSpecs)).toBe(true);
		expect(setting.fieldSpecs.length).toBeGreaterThan(0);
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
		it("M1 Blocks 少了 opposite 名 ⇒ 红 B1 + B1a（#97 前状态）", () => {
			const snap = mutated((s) => {
				s.links = s.links.filter((n) => n !== "Blocked By");
			});
			expect(failuresOf(snap)).toEqual([
				"B1 get-valid-issue-links 恰好 5 项",
				"B1a 名字集合精确相等（含 Blocked By；Related 不得多出 opposite）",
			]);
		});

		it("M2 给 Related 补 opposite（#97 否定项）⇒ 红 B1 + B1a，且点名 Related To 不在允许集", () => {
			const snap = mutated((s) => {
				s.links = [...s.links, "Related To"];
			});
			expect(failuresOf(snap)).toEqual([
				"B1 get-valid-issue-links 恰好 5 项",
				"B1a 名字集合精确相等（含 Blocked By；Related 不得多出 opposite）",
			]);
			expect(reportBootstrap(assertBootstrap(snap))).toContain("Related To");
		});

		it("M3 reconciled 被打脏 ⇒ 只红 C1", () => {
			const snap = mutated((s) => {
				s.setting.reconciled = false;
			});
			expect(failuresOf(snap)).toEqual(["C1 settings/issue.reconciled=true（未被打脏）"]);
		});

		it("M4 空快照 ⇒ 4 条轴全部判红（防空集恒真 / 静默跳过）", () => {
			expect(failuresOf({})).toHaveLength(AXIS_COUNT);
		});
	});

	/**
	 * `D1`：`setting.fieldSpecs[].name` 不得含空白字符（pi-onedev#154 潜伏缺陷触发器）。
	 *
	 * 缺陷本体不在本轮范围（真修 = 名字真相源改从 `/~api/settings/issue` 取，票面 Work 1–4）。
	 * 本轮只保证：**哪天真有人新建了带空格的字段名，校验器当场响亮失败并点名**。
	 * 判据是 `/\s/`（域 = 全部字段名，无位置哨兵、不看前 N 项）。
	 */
	describe("🔴 D1 哨兵：字段名不得含空白（pi-onedev#154）", () => {
		/** 用给定字段名替换快照的 fieldSpecs（其余轴保持干净）。 */
		const withFieldNames = (names: unknown[]): unknown => {
			const snap = structuredClone(REAL_SNAPSHOT) as unknown as {
				setting: Record<string, unknown>;
			};
			snap.setting.fieldSpecs = names.map((name) => ({ name }));
			return snap;
		};

		it("干净快照（当前实例 5 个无空格字段名）⇒ D1 通过，并逐个列出被检查的名字", () => {
			const result = assertBootstrap(REAL_SNAPSHOT);
			expect(result.failures).toEqual([]);
			expect(result.total).toBe(AXIS_COUNT);
			const d1 = result.lines.find((l) => l.startsWith("PASS D1 "));
			expect(d1).toBeDefined();
			for (const name of ["Type", "Priority", "Assignees", "Build", "Tags"]) {
				expect(d1).toContain(name);
			}
		});

		it('塞入 "Wayfinder Role" ⇒ 恰好只红 D1，条目点名该字段 + #154 + 机理', () => {
			const dirty = mutated((s) => {
				s.setting.fieldSpecs = [...s.setting.fieldSpecs, { name: "Wayfinder Role" }];
			});
			const result = assertBootstrap(dirty);
			// 只红 D1：其余 3 条轴不受牵连（负控可判别，C2）。
			expect(result.failures).toHaveLength(1);
			const [entry] = result.failures;
			expect(entry.startsWith("D1 ")).toBe(true);
			// 逐个点名具体违规字段名，不是「有字段名非法」。
			expect(entry).toContain('["Wayfinder Role"]');
			expect(entry).toContain("pi-onedev#154");
			// 机理必须写进条目本身：消毒成连字符 ⇒ 不能当写键。
			expect(entry).toContain("连字符");
			expect(entry).toContain("不能当写键");
			expect(reportBootstrap(result).split("\n").at(-1)).toBe(
				`BOOTSTRAP: FAIL (${AXIS_COUNT - 1}/${AXIS_COUNT}) ${JSON.stringify(result.failures)}`
			);
		});

		it("多个违例全部点名（精确数组，不是「有字段名非法」）", () => {
			const failures = failuresOf(withFieldNames(["Type", "Wayfinder Role", "Team Owner"]));
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain('["Wayfinder Role","Team Owner"]');
		});

		it("制表符 / 换行同样命中（判据是 /\\s/，不只空格）", () => {
			expect(failuresOf(withFieldNames(["Sprint\tName"]))[0]).toContain("Sprint\\tName");
			expect(failuresOf(withFieldNames(["Lead\nName"]))[0]).toContain("Lead\\nName");
		});

		it("空集 fail-closed：快照没给 setting.fieldSpecs ⇒ D1 判红（拿不到数据不算干净）", () => {
			const noSpecs = mutated((s) => {
				(s.setting as unknown as Record<string, unknown>).fieldSpecs = undefined;
			});
			const failures = failuresOf(noSpecs);
			expect(failures).toHaveLength(1);
			expect(failures[0].startsWith("D1 ")).toBe(true);
			expect(failures[0]).toContain("fieldSpecs");
		});

		it("空数组 / 畸形元素同样 fail-closed（防空集恒真与 undefined 旁路）", () => {
			expect(failuresOf(withFieldNames([]))).toHaveLength(1);
			// `[null]` 不能因为「取不到 name」而被当成干净（评审 P2）。
			expect(failuresOf(withFieldNames([null]))).toHaveLength(1);
			expect(failuresOf(withFieldNames([{ name: 42 }]))).toHaveLength(1);
		});
	});

	describe("文档对拍：link 名表必须与 BOOTSTRAP_SPEC 逐项相等", () => {
		it("link 表抽出行数 = 3（防空集恒真）且三对名字与 BOOTSTRAP_SPEC 精确相等", () => {
			const rows = parseDocLinkRows(read(DOC_REL));
			expect(rows).toHaveLength(3);
			// 文档是 3 对（Related 两侧同名），规格是 5 个**唯一**名字 ⇒ 先展开去重再比。
			expect(rows).toEqual([
				{ name: "Sub Issues", opposite: "Parent Issue" },
				{ name: "Related", opposite: "Related" },
				{ name: "Blocks", opposite: "Blocked By" },
			]);
			const docNames = [...new Set(rows.flatMap((r) => [r.name, r.opposite]))].sort();
			expect(docNames).toEqual([...BOOTSTRAP_SPEC.linkNames].sort());
		});

		it("🔴 反证：改文档里的一个 opposite 名必须判红并点名（文档不漂移）", () => {
			const text = read(DOC_REL).replace(" | Blocks | Blocked By |", " | Blocks | Blocks |");
			const rows = parseDocLinkRows(text);
			const docNames = [...new Set(rows.flatMap((r) => [r.name, r.opposite]))].sort();
			expect(docNames).not.toEqual([...BOOTSTRAP_SPEC.linkNames].sort());
			expect(docNames).not.toContain("Blocked By");
		});

		it("文档点名两条只读端点（两个回读面，缺一不可）", () => {
			const text = read(DOC_REL);
			for (const endpoint of ["/~api/tod/get-valid-issue-links", "/~api/settings/issue"]) {
				expect(text, `缺少端点 ${endpoint}`).toContain(endpoint);
			}
		});

		it("文档与脚本互相指路（清单指向校验器，避免两份判据）", () => {
			expect(read(DOC_REL)).toContain("scripts/verify-instance-bootstrap.mjs");
		});

		it("文档记录实测判词（预期的 `BOOTSTRAP: PASS (4/4)`，无双真相）", () => {
			expect(read(DOC_REL)).toContain(`BOOTSTRAP: PASS (${AXIS_COUNT}/${AXIS_COUNT})`);
			// 判词只有一份：文档里不得残留旧轴数（3/3）。
			expect(read(DOC_REL)).not.toContain("BOOTSTRAP: PASS (3/3)");
			expect(read(TRACKER_REL)).not.toContain("BOOTSTRAP: PASS (3/3)");
		});

		it("文档 §3.1 取照片段必须带 fieldSpecs（否则照文档跑会假红 D1）", () => {
			const snapshotFences = parseFences(read(DOC_REL)).filter((f) =>
				f.body.includes('credentials: "same-origin"')
			);
			expect(snapshotFences).toHaveLength(1);
			expect(snapshotFences[0].body).toContain("fieldSpecs");
		});

		it("文档点名 #154 的字段命名约束（新建字段名不要含空格）", () => {
			const text = read(DOC_REL);
			expect(text).toContain("pi-onedev#154");
			expect(text).toContain("不含空格");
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
