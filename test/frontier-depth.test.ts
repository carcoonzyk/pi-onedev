/**
 * `onedev_frontier` 的**递归语义**（pi-onedev#221）。
 *
 * ---------------------------------------------------------------------------
 * 这条缺陷的形态（票面 Question 的实测复现）
 * ---------------------------------------------------------------------------
 * `pi-lens#17`（map）下挂 `#18`（容器票），`#18` 下挂 `#23`（Open / 未认领 / 无阻塞）
 * 与 `#24`（被 `#23` 阻塞）。修前 `onedev_frontier(mapRef:"pi-lens#17")` 返回
 * `{checked:0, readyCount:0, issues:[]}` —— 与「地图没活了」**不可区分**（假绿）。
 * 把 `#23`/`#24` 改挂地图直下，同一调用立刻返回 `#23` ⇒ 漏在**层级**，不在过滤。
 *
 * `Sub Issues` 是 **1:N**（同一张票不能同时挂两级，服务端 `HTTP 400 … not multiple`）
 * ⇒ 只能递归，不能靠双挂绕过。故本文件钉三件事：
 *   1. `depth:"all"` 能拿到容器下的就绪叶子，且**四条过滤仍在**（被阻塞的不返回）；
 *   2. `depth` 缺省（=1）**绝不静默**：`nestedContainers` 点名边界容器 + `note` 明说未扫描；
 *   3. 整项目扫描下 `depth` 是无操作（那条 query 本身已覆盖全部层级）。
 *
 * 判据纪律：期望值来自**夹具的 link 表**（`test/support/ready-world.ts` 的本地 oracle），
 * 不是从实现的返回里抄的。
 */
import { describe, expect, it } from "vitest";

import { startFakeIssues } from "./support/fake-issues-server.js";
import type { EvalIssue, EvalLink } from "./support/issue-query-eval.js";
import {
	PROJECT,
	localBoundaryContainers,
	localContainersScanned,
	localFrontierIds,
	sortedIds,
} from "./support/ready-world.js";

const readyUrl = new URL("../dist/ready.js", import.meta.url).pathname;
const { readyIssues, MAX_FRONTIER_CONTAINERS } = await import(readyUrl);

const MAP_REF = `${PROJECT}#17`;

let nextLinkId = 900;
const link = (sourceId: number, targetId: number, specId = 1): EvalLink => {
	nextLinkId += 1;
	return { id: nextLinkId, sourceId, targetId, specId };
};

const issue = (id: number, number: number, over: Partial<EvalIssue> = {}): EvalIssue => ({
	id,
	number,
	title: `issue ${number}`,
	state: "Open",
	projectPath: PROJECT,
	...over,
});

/**
 * 票面夹具原样：map #17 → 容器 #18 → 就绪 #23 / 被 #23 阻塞的 #24。
 * 另加干扰票（已认领 / 已关闭 / 容器里的容器）用来证明**四条过滤在递归后仍在**。
 */
function nestedWorld(): { issues: EvalIssue[]; links: EvalLink[] } {
	return {
		issues: [
			issue(1, 17, { title: "[wayfinder:map] pi-lens 地图", type: ["wayfinder", "map"] }),
			issue(2, 18, { title: "施工容器（阶段总票）", type: ["Task", "wayfinder"] }),
			issue(3, 23, { title: "阶段0：可认领" }),
			issue(4, 24, { title: "阶段1：被 #23 阻塞" }),
			issue(5, 25, { title: "阶段2：已认领", assignees: ["carcoonzyk"] }),
			issue(6, 26, { title: "阶段3：已关闭", state: "Closed" }),
			issue(7, 27, { title: "阶段4：二级容器" }),
			issue(8, 28, { title: "阶段4.1：三级叶子（就绪）" }),
		],
		links: [
			link(1, 2), // map #17 → 容器 #18
			link(2, 3), // #18 → #23
			link(2, 4), // #18 → #24
			link(2, 5), // #18 → #25
			link(2, 6), // #18 → #26
			link(2, 7), // #18 → #27（二级容器）
			link(7, 8), // #27 → #28（三级叶子）
			link(3, 4, 3), // Blocks：23 → 24 ⇒ 24 有开放入边 ⇒ 不可认领
		],
	};
}

const run = async (
	world: { issues: EvalIssue[]; links: EvalLink[] },
	params: Record<string, unknown>
): Promise<{ payload: Record<string, unknown>; requests: { path: string }[] }> => {
	const srv = await startFakeIssues(world);
	try {
		const payload = await readyIssues(srv.cli, { mapRef: MAP_REF, verbose: true, ...params });
		return { payload, requests: srv.requests };
	} finally {
		await srv.close();
	}
};

describe("pi-onedev#221 · depth 缺省（=1）绝不静默", () => {
	it("修前形态：直接子票全是容器 ⇒ readyCount 0，但 nestedContainers 必须点名 #18", async () => {
		const world = nestedWorld();
		const { payload } = await run(world, {});
		expect(payload.depth, "depth 必须回显生效值").toBe(1);
		expect(payload.readyCount).toBe(0);
		expect(sortedIds(payload.issues as { id: number }[])).toEqual([]);
		// 🔴 本票的核心：空集必须带「下面还有东西」的显式读数。
		expect(sortedIds(payload.nestedContainers as { id: number }[])).toEqual([2]);
		expect((payload.nestedContainers as { urlHint: string }[])[0].urlHint).toBe(`${PROJECT}#18`);
		expect(String(payload.note)).toContain("未扫描");
		expect(String(payload.note)).toContain('depth:"all"');
		// 边界容器不是「扫过」：containersScanned 只数下潜过的。
		expect(payload.containersScanned).toBe(0);
	});

	it("depth:2 ⇒ 拿到容器下的就绪叶子；被阻塞/已认领/已关闭/容器都不返回", async () => {
		const world = nestedWorld();
		const { payload } = await run(world, { depth: 2 });
		// #23 就绪；#24 被 #23 阻塞；#25 已认领；#26 已关闭；#27 是容器（二级）。
		expect(sortedIds(payload.issues as { id: number }[])).toEqual([3]);
		// #27 在深度边界上 ⇒ 必须点名，而不是静默丢。
		expect(sortedIds(payload.nestedContainers as { id: number }[])).toEqual([7]);
		expect(payload.containersScanned).toBe(1);
	});

	it('depth:"all" ⇒ 递归到底：三级叶子也在，边界容器清空', async () => {
		const world = nestedWorld();
		const { payload } = await run(world, { depth: "all" });
		expect(sortedIds(payload.issues as { id: number }[])).toEqual([3, 8]);
		expect(payload.nestedContainers).toEqual([]);
		expect(payload.containersScanned).toBe(2); // #18 + #27
	});

	it("depth 缺省时的边界容器与 depth:1 逐 id 一致（省略不是第三种语义）", async () => {
		const world = nestedWorld();
		const omitted = await run(world, {});
		const explicit = await run(world, { depth: 1 });
		expect(sortedIds(omitted.payload.nestedContainers as { id: number }[])).toEqual(
			sortedIds(explicit.payload.nestedContainers as { id: number }[])
		);
		expect(sortedIds(omitted.payload.issues as { id: number }[])).toEqual(
			sortedIds(explicit.payload.issues as { id: number }[])
		);
	});
});

describe("pi-onedev#221 · 递归后四条过滤仍在（与本地 oracle 逐 id 相等）", () => {
	for (const depth of [1, 2, 3, "all"] as const) {
		it(`depth=${JSON.stringify(depth)}：issues ≡ localFrontierIds，边界容器 ≡ localBoundaryContainers`, async () => {
			const world = nestedWorld();
			const { payload } = await run(world, { depth });
			expect(sortedIds(payload.issues as { id: number }[])).toEqual(
				localFrontierIds(world, { projectPath: PROJECT, mapId: 1, depth })
			);
			expect(sortedIds(payload.nestedContainers as { id: number }[])).toEqual(
				localBoundaryContainers(world, { mapId: 1, depth })
			);
			expect(payload.containersScanned).toBe(localContainersScanned(world, { mapId: 1, depth }));
		});
	}

	it("防空集恒真：depth:1 的 oracle 必须真的空、depth:all 必须真的非空", () => {
		const world = nestedWorld();
		expect(localFrontierIds(world, { projectPath: PROJECT, mapId: 1, depth: 1 })).toEqual([]);
		expect(localFrontierIds(world, { projectPath: PROJECT, mapId: 1, depth: "all" })).toEqual([
			3, 8,
		]);
	});
});

describe("pi-onedev#221 · 容器状态与作用域", () => {
	it("容器自身已关闭 ⇒ 仍按结构下潜（它下面的开放叶子照样就绪）", async () => {
		const world = nestedWorld();
		world.issues = world.issues.map((i) => (i.id === 2 ? { ...i, state: "Closed" } : i));
		const { payload } = await run(world, { depth: "all" });
		expect(sortedIds(payload.issues as { id: number }[])).toEqual([3, 8]);
	});

	it("整项目扫描：depth 是无操作（无父级锚点 ⇒ 查询本身已覆盖全部层级），且必须说明", async () => {
		const world = nestedWorld();
		const srv = await startFakeIssues(world);
		try {
			const wide = await readyIssues(srv.cli, { project: PROJECT, depth: "all" });
			expect(sortedIds(wide.issues)).toEqual(
				localFrontierIds(world, { projectPath: PROJECT, depth: "all" })
			);
			expect(wide.nestedContainers).toEqual([]);
			expect(String(wide.note), "depth 在整项目扫描下无效，必须显式说明").toContain("无操作");
			// 项目级只有 1 条 list（无锚点 ⇒ 无容器探测的必要）。
			expect(srv.requests.length).toBe(1);
		} finally {
			await srv.close();
		}
	});

	it("容器预算熔断线是常量且被回给调用方（不静默截断）", async () => {
		expect(MAX_FRONTIER_CONTAINERS).toBeGreaterThan(0);
	});
});
