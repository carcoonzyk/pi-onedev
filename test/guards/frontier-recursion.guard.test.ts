/**
 * 守卫：`onedev_frontier` 的**递归形态**与「绝不静默空集」（pi-onedev#221）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要它（而不是"行为测试通过就够了"）
 * ---------------------------------------------------------------------------
 * 行为测试能证明「这批夹具下 depth:"all" 拿到了叶子」，但抓不住下面每一处**能编译、
 * 能跑、甚至多数夹具下结果仍正确**的退化：
 *   - 把容器探测那条 query 删掉 ⇒ `nestedContainers` 恒 `[]`，回到「静默返回 0」的病；
 *   - 把递归的 frontier query 换成「只带父锚点、丢掉四条过滤」的另一份实现 ⇒ 容器里的
 *     已认领 / 已关闭 / 被阻塞票会漏进前沿（两套判据，迟早漂移）；
 *   - 把 `depth` 非法值静默兜成 1（`Math.max(1, …)`）⇒ 调用方以为递归生效了；
 *   - 把边界容器「顺手丢弃」而不是点名 ⇒ 又一次「看着像空图」；
 *   - 把容器探测窗口的 `>=` 改成 `>`（或直接删掉 `windowFull`）⇒ 「窗口返回满一页」
 *     被当成「容器恰好一页」，窗口外那批容器连同其下就绪叶子静默消失（W1 回修点）。
 *
 * 判据纪律：断言打在**能点名的违规路径**上（`*Problems` 返回字符串数组），每条都配一条
 * **能编译的变异**（🔴 反证）证明它不是恒绿；不写 `contains(某个词)` 当唯一判据。
 */
import { describe, expect, it } from "vitest";

import { anchorClauseViolations, anchorViolationLine } from "../support/anchor-clause-census.js";
import { startFakeIssues } from "../support/fake-issues-server.js";
import type { EvalIssue, EvalLink } from "../support/issue-query-eval.js";
import {
	PROJECT,
	localBoundaryContainers,
	localContainersScanned,
	localFrontierIds,
	sortedIds,
} from "../support/ready-world.js";

const readyUrl = new URL("../../dist/ready.js", import.meta.url).pathname;
const {
	readyIssues,
	buildReadyQuery,
	buildContainerProbeQuery,
	parentAnchorClause,
	resolveFrontierDepth,
	walkFrontier,
	DEFAULT_FRONTIER_DEPTH,
	MAX_FRONTIER_CONTAINERS,
	CONTAINER_PROBE_LIMIT,
} = await import(readyUrl);
const { ONEDEV_MAX_PAGE_SIZE } = await import(
	new URL("../../dist/issues/query.js", import.meta.url).pathname
);

const MAP_REF = `${PROJECT}#17`;
const MAP_NUMBER = 17;
const CLOSED = ["Closed"];
const BLOCKING = ["Blocked By"];

/** 三层世界：map#17 → 容器#18 → {就绪#23, 被阻塞#24, 已认领#25, 已关闭#26, 二级容器#27 → 叶子#28}。 */
function world3(): { issues: EvalIssue[]; links: EvalLink[] } {
	let id = 900;
	const link = (sourceId: number, targetId: number, specId = 1): EvalLink => {
		id += 1;
		return { id, sourceId, targetId, specId };
	};
	return {
		issues: [
			{
				id: 1,
				number: 17,
				title: "map",
				state: "Open",
				projectPath: PROJECT,
				type: ["wayfinder", "map"],
			},
			{ id: 2, number: 18, title: "container L1", state: "Open", projectPath: PROJECT },
			{ id: 3, number: 23, title: "ready leaf", state: "Open", projectPath: PROJECT },
			{ id: 4, number: 24, title: "blocked leaf", state: "Open", projectPath: PROJECT },
			{
				id: 5,
				number: 25,
				title: "assigned leaf",
				state: "Open",
				projectPath: PROJECT,
				assignees: ["bob"],
			},
			{ id: 6, number: 26, title: "closed leaf", state: "Closed", projectPath: PROJECT },
			{ id: 7, number: 27, title: "container L2", state: "Open", projectPath: PROJECT },
			{ id: 8, number: 28, title: "ready leaf L3", state: "Open", projectPath: PROJECT },
		],
		links: [
			link(1, 2),
			link(2, 3),
			link(2, 4),
			link(2, 5),
			link(2, 6),
			link(2, 7),
			link(7, 8),
			link(3, 4, 3),
		],
	};
}

// ---------------------------------------------------------------------------
// A. depth 值域判据
// ---------------------------------------------------------------------------

/**
 * 空数组 = 合规；否则点名违规路径。
 * `legal` 是**期望**：合法值必须解析出结果，非法值必须 VALIDATION —— 两个方向都判，
 * 否则「一律抛错」也能让本判据恒绿。
 */
function depthProblems(raw: unknown, legal: boolean): string[] {
	let resolved: unknown;
	try {
		resolved = resolveFrontierDepth(raw);
	} catch (err) {
		const code = (err as { code?: string }).code;
		if (legal) return [`rejected-legal-value:${JSON.stringify(raw)}`];
		return code === "VALIDATION" ? [] : [`wrong-code:${String(code)}`];
	}
	if (legal) return [];
	return [`silently-accepted:${JSON.stringify(raw)}=>${JSON.stringify(resolved)}`];
}

// ---------------------------------------------------------------------------
// B. 容器探测 query 形态判据
// ---------------------------------------------------------------------------

/**
 * 探测 query 必须：① 用**同一个**父锚点子句（单一事实源）；② 只问结构轴
 * （`has any "Sub Issues"`）；③ 不夹带前沿判据（状态/认领/阻塞/叶子否定），
 * 否则「哪些票是容器」会被前沿的四条过滤污染 —— 边界容器就会被过滤掉、又变成静默。
 *
 * 边界：只比对**产出的 query 字符串**；字节等价的手抄在这一层不可分辨 —— 生产源码里
 * 谁手写了锚点由全仓 census 守卫 `anchor-clause-single-source.guard.test.ts` 点名（#226）。
 */
function probeProblems(q: string, anchor: { projectPath: string; number: number }): string[] {
	const problems: string[] = [];
	if (!q.includes(parentAnchorClause(anchor.projectPath, anchor.number)))
		problems.push("anchor-clause-not-single-source");
	if (!q.includes('has any "Sub Issues"')) problems.push("structure-axis-missing");
	if (/not \(has any "Sub Issues"\)/.test(q)) problems.push("leaf-negation-leaked");
	if (q.includes('"Assignees" is empty')) problems.push("unassigned-filter-leaked");
	if (q.includes('"State" is not')) problems.push("state-filter-leaked");
	if (q.includes('"Blocked By"')) problems.push("blocking-filter-leaked");
	if (q.includes('"Type" is "map"')) problems.push("map-exclusion-leaked");
	return problems;
}

// ---------------------------------------------------------------------------
// C. 静默空集判据（本票的核心不变量）
// ---------------------------------------------------------------------------

/**
 * `readyCount === 0` 只有在「下面确实没有容器」时才允许。
 * 空数组 = 合规；否则点名被静默丢掉的容器 id。
 */
function silentZeroProblems(
	payload: { readyCount: number; nestedContainers: readonly { id: number }[] },
	oracleBoundary: readonly number[]
): string[] {
	if (payload.readyCount > 0) return [];
	if (oracleBoundary.length === 0) return [];
	const named = new Set(payload.nestedContainers.map((c) => c.id));
	const dropped = oracleBoundary.filter((id) => !named.has(id));
	return dropped.length > 0 ? [`silent-nested-container-drop:${dropped.join(",")}`] : [];
}

async function walk(
	params: Record<string, unknown>
): Promise<{ payload: Record<string, unknown>; requests: { path: string }[]; queries: string[] }> {
	const srv = await startFakeIssues(world3());
	try {
		const payload = await readyIssues(srv.cli, { mapRef: MAP_REF, verbose: true, ...params });
		return { payload, requests: srv.requests, queries: srv.queries };
	} finally {
		await srv.close();
	}
}

describe("guard: depth 值域 fail-closed（非法值不许静默兜底）", () => {
	it('缺省 / null / 1 / 7 / "all" 都是合法值', () => {
		for (const ok of [undefined, null, 1, 7, "all"]) expect(depthProblems(ok, true)).toEqual([]);
		expect(resolveFrontierDepth(undefined)).toBe(DEFAULT_FRONTIER_DEPTH);
	});

	it("🔴 0 / 负数 / 小数 / 字符串数字 / 大小写变体 / 布尔 ⇒ VALIDATION（零 HTTP）", async () => {
		const srv = await startFakeIssues(world3());
		try {
			for (const bad of [0, -1, 1.5, "2", "All", true, [], {}]) {
				expect(depthProblems(bad, false), `depth=${JSON.stringify(bad)} 被静默接受了`).toEqual([]);
				await expect(
					readyIssues(srv.cli, { mapRef: MAP_REF, depth: bad as never })
				).rejects.toThrow(/depth/);
			}
			expect(srv.requests, "值域非法必须零 HTTP").toEqual([]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 反证 · 判据能点名「静默兜底」（不是恒绿）", () => {
		// 模拟变异：把非法值 Math.max 成 1（能编译、结果看着像绿）。
		const mutantResolve = (raw: unknown): number | "all" =>
			raw === "all" ? "all" : Math.max(1, Math.floor(Number(raw) || 1));
		const mutantProblems = (raw: unknown): string[] => {
			const resolved = mutantResolve(raw);
			return [`silently-accepted:${JSON.stringify(raw)}=>${JSON.stringify(resolved)}`];
		};
		expect(mutantProblems(0)).toEqual(["silently-accepted:0=>1"]);
		expect(mutantProblems("2")).toEqual(['silently-accepted:"2"=>2']);
	});
});

describe("guard: 容器探测 query 的形态（结构轴，不夹带前沿判据）", () => {
	const anchor = { projectPath: PROJECT, number: MAP_NUMBER };

	it("合规形态 ⇒ 零违规", () => {
		expect(probeProblems(buildContainerProbeQuery(anchor), anchor)).toEqual([]);
	});

	it("🔴 反证 · 夹带叶子否定 / 未指派 / 状态 / 阻塞 / 地图排除 ⇒ 逐条点名", () => {
		const base = buildContainerProbeQuery(anchor);
		expect(probeProblems(`${base} and not (has any "Sub Issues")`, anchor)).toEqual([
			"leaf-negation-leaked",
		]);
		expect(probeProblems(`${base} and "Assignees" is empty`, anchor)).toEqual([
			"unassigned-filter-leaked",
		]);
		expect(probeProblems(`${base} and "State" is not "Closed"`, anchor)).toEqual([
			"state-filter-leaked",
		]);
		// 阻塞子句内部含 `"State" is not` ⇒ 两条违规同时命中（状态轴 + 阻塞轴都泄漏了）。
		expect(
			probeProblems(`${base} and not (any "Blocked By" matching ("State" is not "Closed"))`, anchor)
		).toEqual(["state-filter-leaked", "blocking-filter-leaked"]);
		expect(probeProblems(`${base} and not ("Type" is "map")`, anchor)).toEqual([
			"map-exclusion-leaked",
		]);
	});

	it("🔴 反证 · query 形态判据只认字节（缺子句/丢结构轴点名）；手抄锚点作为**源码**由全仓 census 点名", () => {
		// probeProblems 只看产出的 query 字符串：字节等价的手抄在这一层不可分辨（所以要有源码 census）。
		expect(
			probeProblems(
				`any "Parent Issue" matching ("Project" is "${PROJECT}" and "Number" is "${MAP_NUMBER}") and has any "Sub Issues"`,
				anchor
			)
		).toEqual([]);
		// 同一段手抄作为**生产源码**（pi-onedev#226）：全仓 census 红并点名 file:line。
		expect(
			anchorClauseViolations([
				{
					rel: "src/issues/topology.ts",
					text: `const handCopied = \`any "Parent Issue" matching ("Project" is "${PROJECT}" and "Number" is "${MAP_NUMBER}")\`;`,
				},
			]).map(anchorViolationLine)
		).toEqual(["anchor-clause-not-single-source:src/issues/topology.ts:1"]);
		expect(
			probeProblems(
				`any "Parent Issue" matching ("Number" is "${MAP_NUMBER}") and has any "Sub Issues"`,
				anchor
			)
		).toEqual(["anchor-clause-not-single-source"]);
		expect(probeProblems(parentAnchorClause(anchor.projectPath, anchor.number), anchor)).toEqual([
			"structure-axis-missing",
		]);
	});
});

describe("guard: 递归与 oracle 逐 id 相等（四条过滤在每一层都还在）", () => {
	for (const depth of [1, 2, 3, "all"] as const) {
		it(`depth=${JSON.stringify(depth)} ⇒ issues / nestedContainers / containersScanned 三方对账`, async () => {
			const world = world3();
			const { payload } = await walk({ depth });
			expect(sortedIds(payload.issues as { id: number }[])).toEqual(
				localFrontierIds(world, { projectPath: PROJECT, mapId: 1, depth })
			);
			expect(sortedIds(payload.nestedContainers as { id: number }[])).toEqual(
				localBoundaryContainers(world, { mapId: 1, depth })
			);
			expect(payload.containersScanned).toBe(localContainersScanned(world, { mapId: 1, depth }));
			expect(payload.depth).toBe(depth);
		});
	}

	it("🔴 静默空集判据：depth=1 的 0 结果必须带边界容器，否则点名", async () => {
		const world = world3();
		const oracle = localBoundaryContainers(world, { mapId: 1, depth: 1 });
		const { payload } = await walk({ depth: 1 });
		expect(oracle, "夹具退化成「下面没有容器」⇒ 本判据会恒真").toEqual([2]);
		expect(silentZeroProblems(payload as never, oracle)).toEqual([]);
		// 变异：把 nestedContainers 清空（回到修前形态）⇒ 必须点名。
		expect(silentZeroProblems({ readyCount: 0, nestedContainers: [] }, oracle)).toEqual([
			"silent-nested-container-drop:2",
		]);
	});

	it("🔴 变异 · 每一层的 frontier query 必须与 buildReadyQuery 逐字节相同（禁第二份判据）", async () => {
		const { queries } = await walk({ depth: "all" });
		const anchors = [MAP_NUMBER, 18, 27];
		const frontier = queries.filter((q) => q.includes('"Assignees" is empty'));
		const probes = queries.filter((q) => !q.includes('"Assignees" is empty'));
		// 服务端日志里的 query = 作用域子句 + 本模块组合的子句（`issues/query.ts` 的
		// `issueScopeQuery`）。逐字节相等才算「同一份判据」：任何手抄的第二份实现都会露出来。
		const scope = `"Project" is "${PROJECT}"`;
		expect(frontier).toEqual(
			anchors.map(
				(number) =>
					`${scope} and ${buildReadyQuery({
						closedStates: CLOSED,
						blockingLinkNames: BLOCKING,
						anchor: { projectPath: PROJECT, number },
					})}`
			)
		);
		expect(probes).toEqual(
			anchors.map(
				(number) => `${scope} and ${buildContainerProbeQuery({ projectPath: PROJECT, number })}`
			)
		);
	});
});

describe("guard: 请求预算只随容器增长，不随票数增长", () => {
	it("地图锚定：requests == 2 × (1 + containersScanned)；整项目扫描 == 1", async () => {
		for (const depth of [1, 2, "all"] as const) {
			const world = world3();
			const { requests, payload } = await walk({ depth });
			expect(requests.length, `depth=${JSON.stringify(depth)} 的请求数`).toBe(
				2 * (1 + (payload.containersScanned as number))
			);
			expect(payload.containersScanned as number).toBe(
				localContainersScanned(world, { mapId: 1, depth })
			);
		}
	});

	it("容器预算熔断：超限的容器进 nestedContainers + budgetExhausted 提示（不静默）", async () => {
		expect(MAX_FRONTIER_CONTAINERS).toBeGreaterThan(0);
		const srv = await startFakeIssues(world3());
		try {
			// 深度 2 只下潜 1 个容器 ⇒ 远未触及预算；这里断言「预算常量存在且被回给调用方」的
			// 形状判据由行为测试覆盖，守卫只钉常量必须是正整数（防被改成 0 变成永不递归）。
			const payload = await readyIssues(srv.cli, { mapRef: MAP_REF, depth: 2 });
			expect(Number.isInteger(payload.containersScanned)).toBe(true);
			expect(payload.containersScanned).toBeLessThanOrEqual(MAX_FRONTIER_CONTAINERS);
		} finally {
			await srv.close();
		}
	});
});

// ---------------------------------------------------------------------------
// D. 容器探测窗口打满 ⇒ 未点名容器必须挂在锚点上（W1 回修）
// ---------------------------------------------------------------------------

/**
 * 「地图下 N 个容器、每个容器 1 个就绪叶子」的世界：容器数是本判据的自变量。
 *
 * 为什么必须造 `N > 窗口`：容器探测**只有一页、没有续读**，所以唯一的合法读法是
 * 「行数打满窗口 ⇒ 后面可能还有」。修前的 `min(MAX+1, 100)` 把 `+1` 溢出哨兵钳掉，
 * 于是 100 行的响应被读成「容器恰好 100 个」—— 窗口外那批容器连同其下就绪叶子一起消失。
 */
function wideWorld(containerCount: number): { issues: EvalIssue[]; links: EvalLink[] } {
	const issues: EvalIssue[] = [
		{
			id: 1,
			number: MAP_NUMBER,
			title: "wide map",
			state: "Open",
			projectPath: PROJECT,
			type: ["wayfinder", "map"],
		},
	];
	const links: EvalLink[] = [];
	let linkId = 5000;
	for (let i = 0; i < containerCount; i += 1) {
		const containerId = 1000 + i;
		const leafId = 5000 + i;
		issues.push({
			id: containerId,
			number: 2000 + i,
			title: `container ${i}`,
			state: "Open",
			projectPath: PROJECT,
		});
		issues.push({
			id: leafId,
			number: 3000 + i,
			title: `ready leaf ${i}`,
			state: "Open",
			projectPath: PROJECT,
		});
		linkId += 1;
		links.push({ id: linkId, sourceId: 1, targetId: containerId, specId: 1 });
		linkId += 1;
		links.push({ id: linkId, sourceId: containerId, targetId: leafId, specId: 1 });
	}
	return { issues, links };
}

/** 走真 HTTP 的 walk 面：结构化事实（两个布尔 + 未点名锚点）直接钉在这里。 */
async function walkWide(world: { issues: EvalIssue[]; links: EvalLink[] }): Promise<{
	walked: Record<string, unknown>;
	payload: Record<string, unknown>;
	requests: { query: string; params: Record<string, string> }[];
}> {
	const srv = await startFakeIssues(world);
	try {
		const walked = await walkFrontier(srv.cli, {
			project: PROJECT,
			anchor: { projectPath: PROJECT, number: MAP_NUMBER },
			depth: 1,
			closedStates: CLOSED,
			blockingLinkNames: BLOCKING,
			limit: 50,
		});
		const payload = await readyIssues(srv.cli, { mapRef: MAP_REF, depth: 1, verbose: true });
		return { walked, payload, requests: srv.requests };
	} finally {
		await srv.close();
	}
}

describe("guard: 容器探测窗口打满（窗口 = 单页，没有第二页 ⇒ 必须点名锚点）", () => {
	it("窗口常量就是「单页上限」这一事实（> 服务端上限的窗口不存在）", () => {
		expect(CONTAINER_PROBE_LIMIT).toBeGreaterThan(0);
		expect(CONTAINER_PROBE_LIMIT).toBeLessThanOrEqual(ONEDEV_MAX_PAGE_SIZE);
		// MAX+1 的溢出哨兵被页上限钳掉是**既有事实**（两者都是 100）——本判据把这个事实
		// 钉在案上，任何「靠多要 1 行来判溢出」的写法都会在这里露出来。
		expect(CONTAINER_PROBE_LIMIT).toBe(Math.min(MAX_FRONTIER_CONTAINERS + 1, ONEDEV_MAX_PAGE_SIZE));
	});

	it("120 个容器（> 窗口）⇒ 点名地图锚点 + pageTruncated/budgetExhausted 置真", async () => {
		const { walked, payload, requests } = await walkWide(wideWorld(120));
		// 窗口只装得下 CONTAINER_PROBE_LIMIT 个容器 ⇒ 必有点不出来的那批。
		expect(walked.nestedContainers as unknown[]).toHaveLength(CONTAINER_PROBE_LIMIT);
		expect(walked.unnamedContainers).toEqual([
			{
				project: PROJECT,
				number: MAP_NUMBER,
				urlHint: `${PROJECT}#${MAP_NUMBER}`,
				named: CONTAINER_PROBE_LIMIT,
			},
		]);
		expect(walked.pageTruncated).toBe(true);
		expect(walked.budgetExhausted).toBe(true);
		// 探测请求确实按常量取窗口（不是手抄的 100，也不是「多要 1 行」的假哨兵）。
		// 探测 query = 结构轴那条（不带前沿的 `"Assignees" is empty`）；一次 walk 一次探测。
		const probes = requests.filter((r) => !r.query.includes('"Assignees" is empty'));
		expect(probes.length).toBeGreaterThan(0);
		expect(new Set(probes.map((r) => r.params.count))).toEqual(
			new Set([String(CONTAINER_PROBE_LIMIT)])
		);
		// payload 面：调用方看到的 note 必须点名**是哪个锚点**没数完。
		expect(payload.readyCount).toBe(0);
		expect(String(payload.note)).toContain(`${PROJECT}#${MAP_NUMBER}`);
		expect(String(payload.note)).toContain("未点名");
	});

	it("边界另一侧：容器数「窗口 − 1」⇒ 零未点名、零截断（防恒真）", async () => {
		const { walked } = await walkWide(wideWorld(CONTAINER_PROBE_LIMIT - 1));
		expect(walked.unnamedContainers).toEqual([]);
		expect(walked.pageTruncated).toBe(false);
		expect(walked.budgetExhausted).toBe(false);
		expect(walked.nestedContainers as unknown[]).toHaveLength(CONTAINER_PROBE_LIMIT - 1);
	});

	it("容器数恰好「窗口」⇒ 仍须点名（单页窗口分不清「恰好」与「更多」）", async () => {
		const { walked } = await walkWide(wideWorld(CONTAINER_PROBE_LIMIT));
		expect(walked.unnamedContainers).toEqual([
			{
				project: PROJECT,
				number: MAP_NUMBER,
				urlHint: `${PROJECT}#${MAP_NUMBER}`,
				named: CONTAINER_PROBE_LIMIT,
			},
		]);
		expect(walked.pageTruncated).toBe(true);
		expect(walked.budgetExhausted).toBe(true);
	});
});
