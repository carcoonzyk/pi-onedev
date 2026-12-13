/**
 * pi-onedev#96 → #72 行为验收：ready 前沿的**完整下推**（单请求）+ 与本地扫描逐 id 对账。
 *
 * 四条验收轴（对齐工单）：
 *  1. 请求数上界：**恒 1**（与候选数 N 无关；改造前 ≥2N）。阻塞轴自 `#72` 起也进了 query
 *     ⇒ 不再有 `1 + K + M` 那一档，也不再有 `blockingSpecIds: []` 这个「关掉过滤」的分支。
 *  2. **集合等价**：下推结果与旧「逐候选扫边」算法（`ready-world.ts` 的 `localFrontierIds`
 *     oracle：独立复刻，不调用被测实现）在夹具上**逐 id 相等**；负控见
 *     `test/guards/ready-blocking-filter.guard.test.ts` C 轴（换名 `"Blocks"` ⇒ 点名差异 id）。
 *  3. `"Assignees" is empty` 的服务端命中集与逐票 `GET /issues/{id}/fields` **逐 id 相等**
 *     （`withFields=true` 分支已按 #86 实测作废，故对账对象是 `/fields` 真相）。
 *  4. `not (has any "Sub Issues")` 命中集与本地 `/links` 扫描 **逐 id 相等**；
 *     负控：换成 `"Blocks"`（合法语法、语义错）必须**点名差异 id** 地爆红。
 *  5. 图归属：`mapRef` 收紧到该地图子单；不带 mapRef 的纯项目扫描必须原样保留
 *     （裁定理由 3：复用 project 会抹掉这个现存合法模式）。
 *
 * 判据基座是 `test/support/fake-issues-server.ts`：真 HTTP + 真语法解析求值，
 * query 写坏即 406（与真服务端同形），绝不静默零行。
 */
import { describe, expect, it } from "vitest";

import { startFakeIssues } from "./support/fake-issues-server.js";
import type { EvalIssue, EvalLink } from "./support/issue-query-eval.js";
import {
	PROJECT,
	childIdsLocal,
	localFrontierIds,
	makeWorld,
	setDiff,
	sortedIds,
} from "./support/ready-world.js";

const readyUrl = new URL("../dist/ready.js", import.meta.url).pathname;
const { readyIssues, buildReadyQuery, resolveReadyScope, DEFAULT_READY_BLOCKING_LINK_NAMES } =
	await import(readyUrl);
const { hasSubIssueChildren } = await import(readyUrl);

const BLOCKING_LINK_NAMES = [...DEFAULT_READY_BLOCKING_LINK_NAMES];

/** 一个只有地图 + N 个子单的世界（请求数轴的夹具：N 可变，其余不变）。 */
function mapWithChildren(count: number): { issues: EvalIssue[]; links: EvalLink[] } {
	const issues: EvalIssue[] = [
		{
			id: 1,
			number: 84,
			title: "[wayfinder:map] n-children",
			state: "Open",
			projectPath: PROJECT,
			type: ["wayfinder", "map"],
		},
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
		.map((child, idx) => ({ id: idx + 1, sourceId: 1, targetId: child.id, specId: 1 }));
	return { issues, links };
}

const MAP_REF = `${PROJECT}#84`;

describe("#72 轴 1 · 请求数与集合等价（断言在真实 HTTP 往返上，不是「变快了」）", () => {
	it("默认参数 ⇒ 恰好 2 次请求（前沿 1 + 容器探测 1），且与候选数 N 无关（改造前 2N，改造中 1+K+M）", async () => {
		for (const n of [1, 5, 25]) {
			const world = mapWithChildren(n);
			const srv = await startFakeIssues(world);
			try {
				const r = await readyIssues(srv.cli, { mapRef: MAP_REF, verbose: true });
				expect(r.readyCount, `N=${n} 的前沿应含全部未指派叶子子单`).toBe(n);
				expect(sortedIds(r.issues), `N=${n}`).toEqual(sortedIds(world.issues.slice(1)));
				// pi-onedev#221：地图锚定路径 = 前沿 query 1 次 + **容器探测** 1 次。
				// 常量 2 是递归能力的必要代价（「这一层还有没有容器」是判定而非投影，行载荷
				// 里没有字段能区分叶子与容器，见 src/issues/frontier-walk.ts 头注释）；
				// 载人的不变量是「与 N 无关」——这里逐 N 断言的就是它。
				expect(srv.requests.length, `N=${n}: 前沿+探测恒 2 次（与票数无关）`).toBe(2);
				expect(srv.requests.filter((q) => /\/(fields|links)$/.test(q.path))).toEqual([]);
				expect(srv.requests[0].path).toBe("/~api/issues");
			} finally {
				await srv.close();
			}
		}
	});

	it("地图排除轴（pi-onedev#153 → #155）：`Type` 含 map 才排除，标题不参与 —— oracle 与实现同形", async () => {
		// 四张票：① 老式标题但字段为空（旧实现会误挡）；② 普通可认领票；
		// ③ 地图（Type 含 map）；④ 同族非地图角色（research，不得被排除）。
		// 排除轴必须命中 ③，跳过 ①②④。
		const world = {
			issues: [
				{
					id: 2,
					number: 85,
					title: "[wayfinder:map] legacy 标题",
					state: "Open",
					projectPath: PROJECT,
				},
				{ id: 3, number: 86, title: "普通票", state: "Open", projectPath: PROJECT },
				{
					id: 4,
					number: 87,
					title: "地图（Type 带 map）",
					state: "Open",
					projectPath: PROJECT,
					type: ["wayfinder", "map"],
				},
				{
					id: 5,
					number: 88,
					title: "research 票（Type 带 wayfinder 但没有 map）",
					state: "Open",
					projectPath: PROJECT,
					type: ["wayfinder", "research"],
				},
			],
			links: [] as EvalLink[],
		};
		const srv = await startFakeIssues(world);
		try {
			const r = await readyIssues(srv.cli, { project: PROJECT, verbose: true });
			expect(sortedIds(r.issues)).toEqual([2, 3, 5]);
			// 与 oracle（独立复刻）逐 id 相等：两边都不许看标题。
			expect(sortedIds(r.issues)).toEqual(localFrontierIds(world, { projectPath: PROJECT }));
			expect(srv.requests.length).toBe(1);
		} finally {
			await srv.close();
		}
	});

	it("夹具世界：下推结果 == 旧「逐候选扫边」算法（逐 id 相等，两条独立真相源）", async () => {
		const world = makeWorld();
		const srv = await startFakeIssues(world);
		try {
			// 地图作用域
			const scoped = await readyIssues(srv.cli, { mapRef: MAP_REF, verbose: true });
			const scopedOracle = localFrontierIds(world, { projectPath: PROJECT, mapId: 1 });
			expect(sortedIds(scoped.issues), `地图作用域不等（oracle=${scopedOracle}）`).toEqual(
				scopedOracle
			);
			// oracle 非空（防空集恒真），且 #85(id 10) 被 #90(id 25) 入边阻塞 ⇒ 不在前沿。
			expect(scopedOracle.length).toBeGreaterThan(0);
			expect(scopedOracle).not.toContain(10);
			expect(scopedOracle).toContain(11);

			// 项目级扫描（同一份 oracle 的另一种作用域）
			srv.reset();
			const wide = await readyIssues(srv.cli, { project: PROJECT, verbose: true });
			const wideOracle = localFrontierIds(world, { projectPath: PROJECT });
			expect(sortedIds(wide.issues)).toEqual(wideOracle);
			// 方向性：11 作为 Blocks 的 **source**（11 → 26）不得被踢出前沿。
			expect(wideOracle).toContain(11);
			expect(srv.requests.length).toBe(1);
		} finally {
			await srv.close();
		}
	});
});

describe('#96 轴 2 · "Assignees" is empty 与逐票 /fields 对账', () => {
	it("服务端命中集 == /fields 逐票扫描（逐 id 相等，不靠 contains 文本）", async () => {
		const world = makeWorld();
		const srv = await startFakeIssues(world);
		try {
			const full = buildReadyQuery({
				closedStates: ["Closed"],
				blockingLinkNames: BLOCKING_LINK_NAMES,
				anchor: { projectPath: PROJECT, number: 84 },
			});
			const base = `"Project" is "${PROJECT}"`;
			const withAssigneesClause = sortedIds(await srv.runQuery(`${base} and ${full}`));
			// 去掉该子句后的差集 == 真正"被指派"的那些票（同一 base，只隔离这一条判据）。
			const withoutClause = sortedIds(
				await srv.runQuery(`${base} and ${full.replace(' and "Assignees" is empty', "")}`)
			);
			const { onlyA } = setDiff(withoutClause, withAssigneesClause);

			// 同一 base 域（地图 #84 的子单）内，逐票 /fields 是与下推 query 完全独立的真相源。
			const mapChildren = childIdsLocal(world.links, 1);
			const expected: number[] = [];
			for (const issue of world.issues) {
				if (!mapChildren.includes(issue.id)) continue;
				if (issue.state === "Closed") continue;
				if ((await srv.fieldsAssignees(issue.id)).length > 0) expected.push(issue.id);
			}
			expect(expected.length, "防空集恒真：夹具里必须真有被指派的子单").toBeGreaterThan(0);
			expect(onlyA, "Assignees 子句命中集与 /fields 真相不符").toEqual(sortedIds(expected));

			// 🔴 负控：谓词换成 `is "bob"`（合法语法，但只命中一半被指派票）⇒ 差集少一个 id。
			const mutant = sortedIds(
				await srv.runQuery(
					`${base} and ${full.replace('"Assignees" is empty', '"Assignees" is "bob"')}`
				)
			);
			const mutantDiff = setDiff(mutant, withAssigneesClause).onlyA;
			const missed = setDiff(sortedIds(expected), mutantDiff);
			expect(withoutClause.length, "基线差集非空").toBeGreaterThan(0);
			expect(
				missed.onlyA.length,
				`变异未被捕获：期望多命中 ${JSON.stringify(sortedIds(expected))}，实际 ${JSON.stringify(mutantDiff)}`
			).toBe(1);
			expect(missed.onlyA[0], "变异必须点名漏掉的那张票").toBe(14);
		} finally {
			await srv.close();
		}
	});

	it("readyIssues 全程不读 /fields（该判据已下推，留着就是死代码）", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			await readyIssues(srv.cli, { mapRef: MAP_REF });
			expect(srv.requests.some((q) => q.path.endsWith("/fields"))).toBe(false);
		} finally {
			await srv.close();
		}
	});
});

describe('#96 轴 3 · 叶子性下推与 "Sub Issues" 链接名负控', () => {
	it('`not (has any "Sub Issues")` 命中集 == 本地 /links 扫描（逐 id 相等）', async () => {
		const world = makeWorld();
		const srv = await startFakeIssues(world);
		try {
			const base = `"Project" is "${PROJECT}"`;
			// 用**实现产出的** query，不是测试里手抄的字面量——否则改坏实现也绿。
			const built = buildReadyQuery({
				closedStates: ["Closed"],
				blockingLinkNames: BLOCKING_LINK_NAMES,
				anchor: { projectPath: PROJECT, number: 84 },
			});
			const server = sortedIds(await srv.runQuery(`${base} and ${built}`));
			// 本地 oracle 对齐同一语义（含 #72 的阻塞轴）：该地图子单 × 非终态 × 未指派 × 无子边 × 无开放入边。
			const local = localFrontierIds(world, { projectPath: PROJECT, mapId: 1 });
			expect(server.length).toBeGreaterThan(0);
			expect(server, "服务端叶子集与本地 links 扫描不等").toEqual(local);
			// “父工单不得出现在前沿”的正面判据（防空集恒真）。
			expect(server).not.toContain(1);
			expect(server).not.toContain(30);
			// 叶子性本身仍由本地 links 扫描独立复核一遍。
			expect(hasSubIssueChildren(world.links, 30)).toBe(true);
		} finally {
			await srv.close();
		}
	});

	it('🔴 负控：链接名换成 "Blocks"（可编译的语义变异）⇒ 必须点名差异 id', async () => {
		const world = makeWorld();
		const srv = await startFakeIssues(world);
		try {
			const base = `"Project" is "${PROJECT}"`;
			const real = sortedIds(await srv.runQuery(`${base} and not (has any "Sub Issues")`));
			const mutant = sortedIds(await srv.runQuery(`${base} and not (has any "Blocks")`));
			const diff = setDiff(mutant, real);
			// 30 有 Sub Issues 无 Blocks ⇒ 变异后被放进前沿；11/25 是 Blocks 的 source ⇒ 变异后被踢出。
			expect(diff.onlyA, '变异把"父工单"放进了前沿，判据没有点名').toEqual([30]);
			expect(diff.onlyB, "变异把 Blocks source 踢出了前沿").toEqual([11, 25]);
			// 对照：真实 query 下两侧相等 ⇒ 上面那条不是恒红判据。
			expect(setDiff(real, real)).toEqual({ onlyA: [], onlyB: [] });
		} finally {
			await srv.close();
		}
	});
});

describe("#96 轴 4 · 图归属（mapRef 收紧 / 纯项目扫描保留）", () => {
	it("mapRef 只返该地图的子单；孤儿与其它父工单的子单不进前沿", async () => {
		const world = makeWorld();
		const srv = await startFakeIssues(world);
		try {
			const r = await readyIssues(srv.cli, { mapRef: MAP_REF, verbose: true });
			const mapChildren = childIdsLocal(world.links, 1);
			// 域由子边定义：结果集必须是该地图子单的子集，且逐 id 等于 oracle。
			expect(sortedIds(r.issues)).toEqual(
				localFrontierIds(world, { projectPath: PROJECT, mapId: 1 })
			);
			expect(sortedIds(r.issues).filter((id) => !mapChildren.includes(id))).toEqual([]);
			expect(r.mapRef).toBe(MAP_REF);
			expect(r.project).toBe(PROJECT);
			const q = srv.queries[0];
			expect(q).toContain(
				`any "Parent Issue" matching ("Project" is "${PROJECT}" and "Number" is "84")`
			);
		} finally {
			await srv.close();
		}
	});

	it("不给 mapRef ⇒ 纯项目扫描原样保留（裁定理由 3）", async () => {
		const world = makeWorld();
		const srv = await startFakeIssues(world);
		try {
			const r = await readyIssues(srv.cli, { project: PROJECT, verbose: true });
			// 项目级前沿比地图级宽：孤儿 #99(20) 被 map 阻塞 ⇒ 不在；#101/#102 在。
			expect(sortedIds(r.issues)).toEqual(localFrontierIds(world, { projectPath: PROJECT }));
			expect(srv.queries[0]).not.toContain('"Parent Issue"');
			expect(r.mapRef).toBeNull();
		} finally {
			await srv.close();
		}
	});

	it("mapRef 的项目前缀即项目范围（project 可省）", () => {
		expect(resolveReadyScope({ mapRef: MAP_REF })).toEqual({ project: PROJECT, mapNumber: 84 });
		expect(resolveReadyScope({ mapRef: "#84", project: PROJECT })).toEqual({
			project: PROJECT,
			mapNumber: 84,
		});
		expect(resolveReadyScope({ mapRef: "84", project: PROJECT })).toEqual({
			project: PROJECT,
			mapNumber: 84,
		});
	});
});
