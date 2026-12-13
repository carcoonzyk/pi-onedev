/**
 * #96 的**同一个**夹具世界 + 本地扫描判据（行为测试与守卫测试共用）。
 *
 * 判据纪律：本地扫描（`/links`、`/fields` 逐票真相）与下推 query **各算一遍**，
 * 只在"两边逐 id 相等"上断言。若谁把 query 的某条子句改坏，两侧必然不等 ——
 * 这才是能抓住语义破坏的判据，而不是"断言 query 里含某个词"。
 */
import { type EvalIssue, type EvalLink, multiValueOf } from "./issue-query-eval.js";

export const PROJECT = "demo";

/** Map #84 的世界：正常子单 / 被指派子单 / 孤儿 / 父工单 / 已关闭子单 / 阻塞边。 */
export function makeWorld(): { issues: EvalIssue[]; links: EvalLink[] } {
	const issues: EvalIssue[] = [
		{
			id: 1,
			number: 84,
			title: "[wayfinder:map] demo map",
			state: "Open",
			projectPath: PROJECT,
			type: ["wayfinder", "map"],
		}, // 地图根
		{ id: 10, number: 85, title: "child A", state: "Open", projectPath: PROJECT },
		{ id: 11, number: 86, title: "child B", state: "Open", projectPath: PROJECT },
		{
			id: 12,
			number: 87,
			title: "child C (assigned bob)",
			state: "Open",
			projectPath: PROJECT,
			assignees: ["bob"],
		},
		{
			id: 14,
			number: 89,
			title: "child D (assigned carol)",
			state: "Open",
			projectPath: PROJECT,
			assignees: ["carol"],
		},
		{
			id: 13,
			number: 88,
			title: "orphan (assigned carol)",
			state: "Open",
			projectPath: PROJECT,
			assignees: ["carol"],
		},
		{ id: 20, number: 99, title: "orphan (no parent)", state: "Open", projectPath: PROJECT },
		{ id: 30, number: 100, title: "parent of two", state: "Open", projectPath: PROJECT },
		{ id: 31, number: 101, title: "child of 30 (a)", state: "Open", projectPath: PROJECT },
		{ id: 32, number: 102, title: "child of 30 (b)", state: "Open", projectPath: PROJECT },
		{ id: 40, number: 103, title: "closed child", state: "Closed", projectPath: PROJECT },
		{ id: 25, number: 90, title: "open blocker", state: "Open", projectPath: PROJECT },
		{ id: 26, number: 91, title: "blocked by 11", state: "Open", projectPath: PROJECT },
		{ id: 2, number: 200, title: "other project issue", state: "Open", projectPath: "other" },
	];
	let nextId = 500;
	const link = (sourceId: number, targetId: number, specId: number): EvalLink => {
		nextId += 1;
		return { id: nextId, sourceId, targetId, specId };
	};
	const links: EvalLink[] = [
		link(1, 10, 1), // map → child A
		link(1, 11, 1), // map → child B
		link(1, 12, 1), // map → child C
		link(1, 14, 1), // map → child D
		link(1, 40, 1), // map → closed child
		link(30, 31, 1), // parent → 31
		link(30, 32, 1), // parent → 32
		link(1, 20, 3), // Blocks: map blocks orphan (direction is NOT queryable, #87)
		link(25, 10, 3), // Blocks: 25 blocks child A (incoming ⇒ A is blocked)
		link(11, 26, 3), // Blocks: child B blocks 26 (SOURCE side ⇒ B is NOT blocked, #2)
	];
	return { issues, links };
}

export function sortedIds(rows: readonly { id: number }[] | readonly number[]): number[] {
	const raw = rows.map((r) => (typeof r === "number" ? r : r.id));
	return [...raw].sort((a, b) => a - b);
}

/** Children of a map (spec-1 target side). */
export function childIdsLocal(links: readonly EvalLink[], mapId: number): number[] {
	return links
		.filter((l) => l.specId === 1 && l.sourceId === mapId && l.targetId !== mapId)
		.map((l) => l.targetId);
}

/** Symmetric difference, so a mismatch always names the offending ids. */
export function setDiff(
	a: readonly number[],
	b: readonly number[]
): { onlyA: number[]; onlyB: number[] } {
	const sa = new Set(a);
	const sb = new Set(b);
	return {
		onlyA: [...sa].filter((x) => !sb.has(x)).sort((x, y) => x - y),
		onlyB: [...sb].filter((x) => !sa.has(x)).sort((x, y) => x - y),
	};
}

/** 旧算法（`#82`/`#96`）里“阻塞 spec id”的默认值：本实例 `Blocks` = specId 3。 */
const BLOCKING_SPEC_IDS = [3] as const;

/**
 * **旧算法**的本地复刻（`pi-onedev#72` 的集合等价 oracle）：逐候选扫边，
 * “被阻塞” = 存在**入边**（本票是 target）且邻居 state 不在 closedStates。
 *
 * 方向性是载人的（`#2` 回归）：本票作为 **source** 的边（我阻塞别人）永不算阻塞。
 * 它只能看到夹具世界本身（不看实现发出的 query），所以拿它跟下推结果对账
 * 才是“两条独立真相源逐 id 相等”，而不是自己跟自己对。
 */
export function openIncomingBlockerIds(
	world: { issues: readonly EvalIssue[]; links: readonly EvalLink[] },
	issueId: number,
	opts: { specIds?: readonly number[]; closedStates?: readonly string[] } = {}
): number[] {
	const specIds = opts.specIds ?? BLOCKING_SPEC_IDS;
	const closed = new Set((opts.closedStates ?? ["Closed"]).map((s) => s.trim().toLowerCase()));
	const neighbors = new Set<number>();
	for (const l of world.links) {
		if (!specIds.includes(l.specId)) continue;
		if (l.targetId !== issueId) continue; // 只认入边
		if (l.sourceId !== issueId) neighbors.add(l.sourceId);
	}
	return [...neighbors]
		.filter((id) => {
			const other = world.issues.find((i) => i.id === id);
			// 旧算法：邻居读不到 ⇒ 当作不阻塞。
			return other !== undefined && !closed.has(other.state.trim().toLowerCase());
		})
		.sort((a, b) => a - b);
}

/**
 * 递归下潜的**本地 oracle**（pi-onedev#221）：沿 spec 1 逐层展开，返回每一层的
 * `{ level, nodes }`。`depth` 用尽即停；`"all"` 递归到底（`visited` 防环）。
 *
 * 与实现侧的 `frontier-walk.ts` **互不调用**：这里只看夹具的 link 表，那边只看
 * 服务端 query 的返回行。两边逐 id 相等才算「递归语义对」，否则就是自己跟自己。
 */
function localLevels(
	world: { links: readonly EvalLink[] },
	rootId: number,
	depth: number | "all"
): { levels: number[][]; boundary: number[] } {
	const visited = new Set<number>([rootId]);
	const levels: number[][] = [];
	let current = [rootId];
	const maxLevels = depth === "all" ? Number.POSITIVE_INFINITY : depth;
	for (let level = 1; level <= maxLevels; level += 1) {
		const next: number[] = [];
		for (const id of current) {
			for (const child of childIdsLocal(world.links, id)) {
				if (visited.has(child)) continue;
				visited.add(child);
				next.push(child);
			}
		}
		if (next.length === 0) {
			current = [];
			break;
		}
		levels.push(next);
		current = next;
	}
	return { levels, boundary: current };
}

/** 一张票是不是**容器**（有 spec 1 子边；自环不算）。 */
function isContainerLocal(links: readonly EvalLink[], id: number): boolean {
	return links.some((l) => l.specId === 1 && l.sourceId === id && l.targetId !== id);
}

/**
 * **旧算法的完整前沿**（`#96`/`#82` 形态）：服务端候选筛选（非终态 / 未指派 / 叶子 /
 * 图归属）+ 逐候选入边扫边。`pi-onedev#72` 把最后那一步下推成 DSL 谓词，本函数就是
 * “下推前的答案”——拿它跟下推结果**逐 id 相等**，才是两条独立真相源对账。
 *
 * `pi-onedev#221`：`depth` 省略 = 1（只看锚点直接子票，与修前同义）；数字 = 下潜层数；
 * `"all"` = 递归到底。层内候选仍走同一套四条过滤（非终态 / 未指派 / 非地图 / 叶子 /
 * 无开放入边），因此「递归之后过滤还在不在」也由这条对账判死。
 *
 * 地图判据与 `src/map-guard.ts` **同轴**（pi-onedev#153 → #155：`Type` 含 `map`，标题不参与），
 * 但在这里**重写一份**（oracle 不得直接调用被测实现，否则那一条判据就变成自己跟自己対）。
 * 标题轴在这里是被**刻意丢弃**的：旧实现用它判身份，那条规则对真地图全 MISS。
 */
export function localFrontierIds(
	world: { issues: readonly EvalIssue[]; links: readonly EvalLink[] },
	opts: {
		projectPath?: string;
		/** 只算该地图的 Sub Issues 子单（省略 = 项目级扫描）。 */
		mapId?: number;
		closedStates?: readonly string[];
		/** 下潜层数（默认 1 = 只看锚点直接子票；`"all"` = 递归到底）。 */
		depth?: number | "all";
	} = {}
): number[] {
	const closed = new Set((opts.closedStates ?? ["Closed"]).map((s) => s.trim().toLowerCase()));
	const children =
		opts.mapId === undefined
			? null
			: new Set(localLevels(world, opts.mapId, opts.depth ?? 1).levels.flat());
	// `Type` 是地图身份的**唯一**承载（pi-onedev#155：旧的复合标签字段已退役）。
	const isMap = (i: EvalIssue): boolean => multiValueOf(i.type).includes("map");
	return sortedIds(
		world.issues
			.filter((i) => opts.projectPath === undefined || i.projectPath === opts.projectPath)
			.filter((i) => !closed.has(i.state.trim().toLowerCase()))
			.filter((i) => (i.assignees ?? []).length === 0)
			.filter((i) => !isMap(i))
			.filter((i) => children === null || children.has(i.id))
			.filter((i) => !world.links.some((l) => l.specId === 1 && l.sourceId === i.id))
			.filter(
				(i) => openIncomingBlockerIds(world, i.id, { closedStates: [...closed] }).length === 0
			)
			.map((i) => i.id)
	);
}

/**
 * 深度/预算**边界**上的容器票（pi-onedev#221）：`depth` 用尽时那一层发现的容器 ——
 * 它们的子票**没有**被扫描，实现侧必须逐 id 点名（`nestedContainers`），不许静默。
 */
export function localBoundaryContainers(
	world: { links: readonly EvalLink[] },
	opts: { mapId: number; depth: number | "all" }
): number[] {
	const { levels, boundary } = localLevels(world, opts.mapId, opts.depth);
	if (opts.depth === "all" || levels.length < opts.depth) return [];
	return sortedIds(boundary.filter((id) => isContainerLocal(world.links, id)));
}

/**
 * 实现侧 `containersScanned` 的 oracle：**被下潜过**的容器数。
 *
 * 语义边界（与 `frontier-walk.ts` 的循环同形）：第 L 层锚点发现的容器只有在
 * `L < depth` 时才会被下潜；第 `depth` 层发现的容器是**边界**（只点名、不扫）。
 * `"all"` 没有边界（一直下潜到没有子票为止）。
 */
export function localContainersScanned(
	world: { links: readonly EvalLink[] },
	opts: { mapId: number; depth: number | "all" }
): number {
	const { levels } = localLevels(world, opts.mapId, opts.depth);
	const descended = opts.depth === "all" ? levels : levels.slice(0, Math.max(0, opts.depth - 1));
	return descended.flat().filter((id) => isContainerLocal(world.links, id)).length;
}
