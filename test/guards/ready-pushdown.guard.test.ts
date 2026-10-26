/**
 * 守卫：ready 前沿**下推形态**的结构性不变量（pi-onedev#96 → #72 完成阻塞轴）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要它（而不是"行为测试通过就够了"）
 * ---------------------------------------------------------------------------
 * 行为测试能证明"当前这批夹具下结果对"，但抓不住**形态退化**：#96/#72 的价值全在
 * "一条 query、零 per-issue 跟单"。下面每一处退化都是**能编译、能跑、甚至多数
 * 夹具下结果仍正确**的变异：
 *   - 把 `not (has any "Sub Issues")` 的括号摘掉        → 真服务端 406，而假服务端若
 *     用正则扫关键词就会被静默忽略 ⇒ 旧式夹具下全绿；
 *   - 把算子写成 `"has any"`                            → 同上 406；
 *   - 把 `"Sub Issues"` 换成 `"Blocks"`                 → 合法语法、语义错；
 *   - 把 `project` 复用成地图锚点（`"Number" is "demo#84"`）→ 406 Invalid number；
 *   - 悄悄把 `listIssues` 的 `offset` 换成 `getPaged`   → 请求数从「恒 1」退化成
 *     `1 + ceil(P/100)`（整页返回时会多打一次），上界论证当场失效；
 *   - **把阻塞子句换成 `any "Blocks"`（pi-onedev#72）** → 合法语法，但方向反了：
 *     `Blocks` 是**出边**（我阻塞别人），`Blocked By` 才是入边（别人阻塞我）。
 *
 * 判据纪律：断言打在**能点名的违规路径**上（`queryProblems` 返回路径字符串），
 * 且每条都配一条**能编译的变异**证明它不是恒绿；不写 `contains(某个词)` 当判据。
 */
import { describe, expect, it } from "vitest";

import { startFakeIssues } from "../support/fake-issues-server.js";
import type { EvalIssue, EvalLink } from "../support/issue-query-eval.js";
import { PROJECT, makeWorld, sortedIds } from "../support/ready-world.js";

const readyUrl = new URL("../../dist/ready.js", import.meta.url).pathname;
const { readyIssues, buildReadyQuery, resolveReadyScope, SUB_ISSUES_LINK_NAME } = await import(
	readyUrl
);

const MAP_REF = `${PROJECT}#84`;
/**
 * 地图排除子句（pi-onedev#153 设计变更后为**双形态**）：主判据是 `Type` 含 `map`（多值
 * ChoiceField 的成员判定），`Tags` 旧标记是迁移期兜底（存量 80 张地图尚未迁移，迁移属 #152）。
 * 两条都必需：只留一条就会漏掉其中一种形态。空地图根节点没有 Sub Issues 边，叶子谓词抱不住它。
 */
const MAP_TYPE_EXCLUSION = 'not ("Type" is "map")';
const MAP_LEGACY_EXCLUSION = 'not ("Tags" is "wayfinder:map")';
/** 默认阻塞 link 名（`#97` 给 spec 3 补的 opposite 名）。 */
const BLOCKED_BY = "Blocked By";

/**
 * 判据：把 query 与"必须成立的不变量"比对，返回**违规路径**（空数组 = 合规）。
 * 这是本守卫唯一的真相源；下面每条反证都断言违规路径**精确地**是哪一个。
 */
function queryProblems(q: string, opts: { map: boolean }): string[] {
	const problems: string[] = [];
	// `is not` 是二元否定谓词，不是一元 `not`；先摘掉它，避免把正常形态判成违规。
	const unaryScope = q.replace(/\bis not\b/g, "is-not");
	if (/(?:^|\s)not\s+(?!\()/.test(unaryScope)) problems.push("not-without-parens");
	if (q.includes('"has any"')) problems.push("quoted-has-any-operator");
	if (!q.includes(`not (has any "${SUB_ISSUES_LINK_NAME}")`)) problems.push("leaf-only-missing");
	if (!q.includes('"Assignees" is empty')) problems.push("unassigned-missing");
	// pi-onedev#72：阻塞轴已下推 ⇒ 必须**在 query 里**，且必须是入边那一侧的名字。
	if (!q.includes(`not (any "${BLOCKED_BY}" matching ("State" is not "Closed"))`))
		problems.push("blocking-clause-missing");
	if (/any "Blocks" matching|has any "Blocks"/.test(q)) problems.push("blocking-direction-flipped");
	// pi-onedev#153：地图排除必须是**字段谓词**，且**新旧两种形态都得到**（只留一条就漏一种形态）。
	if (!q.includes(MAP_TYPE_EXCLUSION)) problems.push("map-type-exclusion-missing");
	if (!q.includes(MAP_LEGACY_EXCLUSION)) problems.push("map-legacy-exclusion-missing");
	if (/"Title" contains "wayfinder/i.test(q)) problems.push("map-identity-by-title");
	if (opts.map) {
		const anchor = /any "Parent Issue" matching \("Project" is "[^"]*" and "Number" is "\d+"\)/;
		if (!anchor.test(q)) problems.push("map-anchor-shape");
		const doubleProject = q.match(/"Project" is /g) ?? [];
		if (doubleProject.length !== 1) problems.push("map-anchor-project-conjuncts");
	} else if (q.includes('"Parent Issue"')) {
		problems.push("map-anchor-unexpected");
	}
	return problems;
}

function childWorld(count: number): { issues: EvalIssue[]; links: EvalLink[] } {
	const issues: EvalIssue[] = [
		{ id: 1, number: 84, title: "[wayfinder:map] bulk", state: "Open", projectPath: PROJECT },
		...Array.from({ length: count }, (_, i) => ({
			id: 100 + i,
			number: 200 + i,
			title: `child ${i}`,
			state: "Open",
			projectPath: PROJECT,
		})),
	];
	const links: EvalLink[] = issues
		.slice(1)
		.map((c, idx) => ({ id: idx + 1, sourceId: 1, targetId: c.id, specId: 1 }));
	return { issues, links };
}

describe("guard: ready 下推的 query 形态（pi-onedev#96 / #72）", () => {
	const blockingLinkNames = [BLOCKED_BY];
	const withMap = buildReadyQuery({
		closedStates: ["Closed"],
		blockingLinkNames,
		map: { projectPath: PROJECT, number: 84 },
	});
	const projectWide = buildReadyQuery({ closedStates: ["Closed"], blockingLinkNames });

	it("两种模式的 query 都合规", () => {
		expect(queryProblems(withMap, { map: true })).toEqual([]);
		expect(queryProblems(projectWide, { map: false })).toEqual([]);
	});

	it("🔴 反证 · 摘掉 `not` 的括号（真服务端 406 的形态）必须点名 not-without-parens", () => {
		const mutant = withMap.replace('not (has any "Sub Issues")', 'not has any "Sub Issues"');
		expect(queryProblems(mutant, { map: true })).toEqual([
			"not-without-parens",
			"leaf-only-missing",
		]);
	});

	it('🔴 反证 · 把算子写成 "has any"（真服务端 406 的形态）必须点名 quoted-has-any-operator', () => {
		const mutant = withMap.replace('has any "Sub Issues"', '"has any" "Sub Issues"');
		expect(queryProblems(mutant, { map: true })).toContain("quoted-has-any-operator");
	});

	it('🔴 反证 · 链接名换成 "Blocks"（合法语法、语义错）必须点名 leaf-only-missing', () => {
		const mutant = withMap.replace('has any "Sub Issues"', 'has any "Blocks"');
		const problems = queryProblems(mutant, { map: true });
		expect(problems).toContain("leaf-only-missing");
		// 换掉叶子性子句后阻塞子句仍在，故只需叶子性那条；方向翻转由下一条专门判。
		expect(problems).not.toContain("blocking-clause-missing");
	});

	it("🔴 反证 · 阻塞子句整条摘掉（回到 #96 的「逐候选扫边」形态）必须点名 blocking-clause-missing", () => {
		const mutant = withMap.replace(
			` and not (any "${BLOCKED_BY}" matching ("State" is not "Closed"))`,
			""
		);
		expect(queryProblems(mutant, { map: true })).toEqual(["blocking-clause-missing"]);
	});

	it('🔴 反证 · 阻塞子句换成入边/出边反了的 "Blocks" 必须点名 blocking-direction-flipped', () => {
		const mutant = withMap.replace(
			`not (any "${BLOCKED_BY}" matching ("State" is not "Closed"))`,
			'not (any "Blocks" matching ("State" is not "Closed"))'
		);
		const problems = queryProblems(mutant, { map: true });
		expect(problems).toContain("blocking-direction-flipped");
		expect(problems).toContain("blocking-clause-missing");
	});

	it("🔴 反证 · 地图排除子句整条摘掉（空地图会漏进前沿）必须点名两条缺席", () => {
		const mutant = withMap.replace(` and ${MAP_TYPE_EXCLUSION} and ${MAP_LEGACY_EXCLUSION}`, "");
		expect(queryProblems(mutant, { map: true })).toEqual([
			"map-type-exclusion-missing",
			"map-legacy-exclusion-missing",
		]);
	});

	it("🔴 反证 · 只摘掉 Type 主判据（新形态地图漏进前沿）必须只点名 map-type-exclusion-missing", () => {
		const mutant = withMap.replace(` and ${MAP_TYPE_EXCLUSION}`, "");
		expect(queryProblems(mutant, { map: true })).toEqual(["map-type-exclusion-missing"]);
	});

	it("🔴 反证 · 只摘掉 Tags 迁移兑底（存量地图漏进前沿）必须只点名 map-legacy-exclusion-missing", () => {
		const mutant = withMap.replace(` and ${MAP_LEGACY_EXCLUSION}`, "");
		expect(queryProblems(mutant, { map: true })).toEqual(["map-legacy-exclusion-missing"]);
	});

	it("🔴 反证 · 地图身份退回标题启发式（#153 的病）必须点名两条缺席 + 标题旁路", () => {
		const mutant = withMap.replace(
			`${MAP_TYPE_EXCLUSION} and ${MAP_LEGACY_EXCLUSION}`,
			'"Title" contains "wayfinder:map"'
		);
		const problems = queryProblems(mutant, { map: true });
		expect(problems).toEqual([
			"map-type-exclusion-missing",
			"map-legacy-exclusion-missing",
			"map-identity-by-title",
		]);
	});

	it('🔴 反证 · 地图锚点退化成 `"Number" is "demo#84"` 必须点名 map-anchor-shape', () => {
		const mutant = withMap.replace('"Number" is "84"', `"Number" is "${PROJECT}#84"`);
		expect(queryProblems(mutant, { map: true })).toEqual(["map-anchor-shape"]);
	});

	it("🔴 反证 · 无 mapRef 时凭空加上父锚点必须点名 map-anchor-unexpected", () => {
		const problems = queryProblems(
			`${projectWide} and any "Parent Issue" matching ("Number" is "84")`,
			{
				map: false,
			}
		);
		expect(problems).toEqual(["map-anchor-unexpected"]);
	});

	it("三条语法陷阱在**解析侧**必须是 406（而不是静默零行）", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const base = `"Project" is "${PROJECT}"`;
			const malformed = [
				withMap.replace('not (has any "Sub Issues")', 'not has any "Sub Issues"'),
				withMap.replace('has any "Sub Issues"', '"has any" "Sub Issues"'),
				withMap.replace('"Number" is "84"', `"Number" is "${PROJECT}#84"`),
			];
			for (const bad of malformed) {
				await expect(srv.runQuery(`${base} and ${bad}`)).rejects.toThrow(/HTTP 406/);
			}
			// 对照：合规形态必须能求值（证明 406 那条不是恒红）。
			const ok = await srv.runQuery(`${base} and ${withMap}`);
			expect(Array.isArray(ok)).toBe(true);
		} finally {
			await srv.close();
		}
	});
});

describe("guard: 请求上界恒 1（pi-onedev#96 的轴在 #72 之后覆盖全部候选）", () => {
	it("默认参数（阻塞过滤恒开）⇒ 恒 1 请求（N=1/25/60；60 已越过单页窗口 ⇒ 必须给截断提示）", async () => {
		for (const n of [1, 25, 60]) {
			const srv = await startFakeIssues(childWorld(n));
			try {
				const r = await readyIssues(srv.cli, { mapRef: MAP_REF });
				expect(srv.requests.length, `N=${n} 的请求数`).toBe(1);
				const truncated = r.note?.includes("截断") ?? false;
				expect(truncated, `N=${n} 的截断提示缺失（note=${r.note}）`).toBe(n > 51);
			} finally {
				await srv.close();
			}
		}
	});

	it("阻塞谓词已下推：query 里出现 Blocked By 子句，且零 /links、零 /issues/{id}", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			await readyIssues(srv.cli, { mapRef: MAP_REF });
			const q = srv.queries[0];
			expect(q).toContain(`not (any "${BLOCKED_BY}" matching ("State" is not "Closed"))`);
			expect(q).not.toMatch(/any "Blocks" matching/);
			expect(srv.requests.some((r) => r.path.endsWith("/links"))).toBe(false);
			expect(srv.requests.some((r) => /^\/~api\/issues\/\d+$/.test(r.path))).toBe(false);
		} finally {
			await srv.close();
		}
	});

	it("project 与 mapRef 项目不一致 ⇒ fail-fast（点名两者、零请求）", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			await expect(
				readyIssues(srv.cli, { project: "another/proj", mapRef: MAP_REF })
			).rejects.toThrow(/another\/proj[\s\S]*demo/);
			expect(srv.requests, "fail-fast 不许先发一次请求再报错").toEqual([]);
		} finally {
			await srv.close();
		}
	});

	it("无项目范围（裸 mapRef 且无 project）⇒ fail-fast，而不是静默零行", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			await expect(readyIssues(srv.cli, { mapRef: "#84" })).rejects.toThrow(/缺少项目范围/);
			expect(srv.requests).toEqual([]);
			expect(() => resolveReadyScope({})).toThrow(/缺少项目范围/);
		} finally {
			await srv.close();
		}
	});

	it("mapRef 文法错误（非 #N 形态）⇒ fail-fast 且点名 mapRef", () => {
		expect(() => resolveReadyScope({ mapRef: "wayfinder:map" })).toThrow(/mapRef/);
		expect(() => resolveReadyScope({ project: PROJECT, mapRef: "abc" })).toThrow(/mapRef/);
	});

	it("叶子性/未指派下推后，本地不再有 per-candidate 的 /fields 兜底（防两套并存）", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			await readyIssues(srv.cli, { mapRef: MAP_REF });
			expect(srv.requests.filter((r) => r.path.endsWith("/fields"))).toEqual([]);
			// 排序断言：夹具里被指派/被父化/被阻塞的票绝不出现在前沿。
			const r = await readyIssues(srv.cli, { mapRef: MAP_REF, verbose: true });
			expect(sortedIds(r.issues)).toEqual([11]);
		} finally {
			await srv.close();
		}
	});
});
