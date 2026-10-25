/**
 * pi-onedev#96 行为验收：ready 前沿的**下推**（单请求）+ 与本地扫描的逐 id 对账。
 *
 * 四条验收轴（对齐工单）：
 *  1. 请求数上界：显式 `blockingSpecIds: []`（未启用阻塞过滤）⇒ **恒 1**（与候选数 N 无关；
 *     改造前 ≥2N）；给了非空 spec ids ⇒ `1 + K + M` 精确值（K=页面行数、M=其入边开放邻居去重数）。
 *     （pi-onedev#82：**省略**该参数已不再是『未过滤的 1 请求』，而是 fail-closed 的 0 请求 +
 *     VALIDATION 错误 —— 那种形态由 `test/guards/ready-blocking-filter.guard.test.ts` 坐镇。）
 *  2. `"Assignees" is empty` 的服务端命中集与逐票 `GET /issues/{id}/fields` **逐 id 相等**
 *     （`withFields=true` 分支已按 #86 实测作废，故对账对象是 `/fields` 真相）。
 *  3. `not (has any "Sub Issues")` 命中集与本地 `/links` 扫描 **逐 id 相等**；
 *     负控：换成 `"Blocks"`（合法语法、语义错）必须**点名差异 id** 地爆红。
 *  4. 图归属：`mapRef` 收紧到该地图子单；不带 mapRef 的纯项目扫描必须原样保留
 *     （裁定理由 3：复用 project 会抹掉这个现存合法模式）。
 *
 * 判据基座是 `test/support/fake-issues-server.ts`：真 HTTP + 真语法解析求值，
 * query 写坏即 406（与真服务端同形），绝不静默零行。
 */
import { describe, expect, it } from "vitest";

import { startFakeIssues } from "./support/fake-issues-server.js";
import type { EvalIssue, EvalLink } from "./support/issue-query-eval.js";
import { PROJECT, childIdsLocal, makeWorld, setDiff, sortedIds } from "./support/ready-world.js";

const readyUrl = new URL("../dist/ready.js", import.meta.url).pathname;
const { readyIssues, buildReadyQuery, resolveReadyScope } = await import(readyUrl);
const { hasSubIssueChildren } = await import(readyUrl);

/** 一个只有地图 + N 个子单的世界（请求数轴的夹具：N 可变，其余不变）。 */
function mapWithChildren(count: number): { issues: EvalIssue[]; links: EvalLink[] } {
	const issues: EvalIssue[] = [
		{ id: 1, number: 84, title: "[wayfinder:map] n-children", state: "Open", projectPath: PROJECT },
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

describe("#96 轴 1 · 请求数上界（断言在真实 HTTP 往返上，不是「变快了」）", () => {
	it("显式 blockingSpecIds: [] ⇒ 恰好 1 次请求，且与候选数 N 无关（改造前 ≥2N）", async () => {
		for (const n of [1, 5, 25]) {
			const world = mapWithChildren(n);
			const srv = await startFakeIssues(world);
			try {
				const r = await readyIssues(srv.cli, {
					mapRef: MAP_REF,
					blockingSpecIds: [],
					verbose: true,
				});
				expect(r.readyCount, `N=${n} 的前沿应含全部未指派叶子子单`).toBe(n);
				expect(sortedIds(r.issues), `N=${n}`).toEqual(sortedIds(world.issues.slice(1)));
				// 改造前该形状的成本是 2N（每票一次 /fields + 一次 /links）。
				expect(srv.requests.length, `N=${n}: 改造前 ≥${2 * n} 次请求`).toBe(1);
				expect(srv.requests.filter((q) => /\/(fields|links)$/.test(q.path))).toEqual([]);
				expect(srv.requests[0].path).toBe("/~api/issues");
			} finally {
				await srv.close();
			}
		}
	});

	it("给了 blockingSpecIds ⇒ 恰好 1 + K + M（K=页面行数，M=其入边开放邻居去重数）", async () => {
		const world = makeWorld();
		const srv = await startFakeIssues(world);
		try {
			const r = await readyIssues(srv.cli, {
				mapRef: MAP_REF,
				blockingSpecIds: [3],
				verbose: true,
			});
			// 服务端过滤后 K=2（child A / child B）；A 的入边邻居 25 开放 ⇒ M=1；
			// B 只有出边（11 → 26）⇒ 26 不得被请求（#2 方向性）。
			const paths = srv.requests.map((q) => q.path);
			expect(paths.filter((p) => p === "/~api/issues").length, "列表请求").toBe(1);
			expect(paths.filter((p) => p.endsWith("/links")).length, "K").toBe(2);
			expect(
				paths.filter((p) => /^\/~api\/issues\/\d+$/.test(p)),
				"M"
			).toEqual(["/~api/issues/25"]);
			expect(srv.requests.length).toBe(1 + 2 + 1);
			expect(sortedIds(r.issues)).toEqual([11]);
			expect(r.issues[0].blockedBy).toEqual([]);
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
				map: { projectPath: PROJECT, number: 84 },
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
			await readyIssues(srv.cli, { mapRef: MAP_REF, blockingSpecIds: [] });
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
				map: { projectPath: PROJECT, number: 84 },
			});
			const server = sortedIds(await srv.runQuery(`${base} and ${built}`));
			// 本地 oracle 对齐同一语义：该地图子单 × 非终态 × 未指派 × 无子边。
			const mapChildren = childIdsLocal(world.links, 1);
			const local = sortedIds(
				world.issues
					.filter((i) => mapChildren.includes(i.id))
					.filter((i) => i.state !== "Closed")
					.filter((i) => (i.assignees ?? []).length === 0)
					.filter((i) => !hasSubIssueChildren(world.links, i.id))
					.map((i) => i.id)
			);
			expect(server.length).toBeGreaterThan(0);
			expect(server, "服务端叶子集与本地 links 扫描不等").toEqual(local);
			// “父工单不得出现在前沿”的正面判据（防空集恒真）。
			expect(server).not.toContain(1);
			expect(server).not.toContain(30);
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
			const r = await readyIssues(srv.cli, {
				mapRef: MAP_REF,
				blockingSpecIds: [],
				verbose: true,
			});
			expect(sortedIds(r.issues)).toEqual([10, 11]);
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
			const r = await readyIssues(srv.cli, {
				project: PROJECT,
				blockingSpecIds: [],
				verbose: true,
			});
			expect(sortedIds(r.issues)).toEqual([10, 11, 20, 25, 26, 31, 32]);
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
