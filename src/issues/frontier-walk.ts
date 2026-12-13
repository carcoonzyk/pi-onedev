/**
 * onedev_frontier 的**递归下潜**面（pi-onedev#221）。
 *
 * ---------------------------------------------------------------------------
 * 病史：只扫直接子票 ⇒ 假绿级漏单
 * ---------------------------------------------------------------------------
 * 修前实现把地图锚点当成唯一父级（`any "Parent Issue" matching (map)`），于是
 * 「地图 → 容器票 → 叶子票」两层结构下**全部就绪叶子都拿不到**，载荷却是
 * `{checked:0, readyCount:0, issues:[]}` —— 与「地图真的没活了」不可区分。
 * `pi-lens#17` 实测：`#18` 是容器，`#23`（Open/未认领/无阻塞）挂在 `#18` 下，
 * 前沿返回 0；把 `#23` 改挂地图直下，同一调用立刻返回它 ⇒ 漏在**层级**，不在过滤。
 *
 * `Sub Issues` 是 **1:N**（source=父，target=子，且服务端拒绝第二父：`HTTP 400 …
 * Opposite side of link spec is not multiple`）⇒ 不能靠「同时挂两级」绕过，只能递归。
 *
 * ---------------------------------------------------------------------------
 * 为什么每条锚点要**两次**请求（预算的诚实口径）
 * ---------------------------------------------------------------------------
 * 递归需要两个互不相通的事实：
 *   1. 「这一层的**前沿**行」= 四条过滤（非终态 / 未指派 / 叶子 / 无开放阻塞链）全在
 *      服务端谓词里（`ready-query.ts` 的 `buildReadyQuery`，pi-onedev#96/#72 的下推）；
 *   2. 「这一层还有没有**容器**」= `has any "Sub Issues"` 这个**结构性**谓词。
 * 二者不能塞进同一条 query 再在客户端拆开：`has any "Sub Issues"` 是**判定**而不是
 * **投影**，行载荷里没有任何字段能区分「叶子」与「容器」。故一次查询只能给一个集合。
 *
 * 于是本模块的预算是**常量级、与票数无关**的：
 *   - 整项目扫描（无 `mapRef`）：**1** 次（无层级锚点 ⇒ 查询本身已覆盖全部层级，
 *     递归是无操作，见 `walkFrontier` 头注释）；
 *   - 地图锚定、`depth=1`：**2** 次（前沿 1 + 容器探测 1）；
 *   - 递归：`2 × (1 + 下潜的容器数)`，上界由 {@link MAX_FRONTIER_CONTAINERS} 熔断。
 * 这**不是**「每候选一次」的回退（`#96/#72` 删掉的是 2N 的 per-candidate 扫边）：
 * 请求数只随**容器**增长，不随票数增长。
 *
 * ---------------------------------------------------------------------------
 * 两条不许静默的边界
 * ---------------------------------------------------------------------------
 * - **深度边界**：`depth` 用尽时发现的容器一律进 `nestedContainers`（带 ref/title/state），
 *   并在 `note` 里明说「其下子票未扫描」—— 这正是本票要消灭的「静默返回 0」。
 * - **容器预算**：{@link MAX_FRONTIER_CONTAINERS} 用尽后不再下潜，剩余容器同样进
 *   `nestedContainers` + `budgetExhausted:true`，绝不静默截断。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import type { Issue } from "../types.js";
import { ONEDEV_MAX_PAGE_SIZE, listIssuesDetailed } from "./query.js";
import { buildContainerProbeQuery, buildReadyQuery } from "./ready-query.js";

/**
 * 一次下潜最多访问多少个容器（熔断线）。
 *
 * 与 `topology.ts` 的 `MAX_SUB_ISSUE_NODES` 同一档（100）：深树不是病理，但无界递归
 * 会把一次前沿探针变成几百次请求。超限**必须**显式回给调用方（`budgetExhausted`），
 * 因为「半张图当整张图」正是本票要治的形态。
 */
export const MAX_FRONTIER_CONTAINERS = 100;

/**
 * `depth` 的值域（语义对齐 `onedev_issue get` 的 `get_sub_issues`，pi-onedev#90）：
 * 正整数 = 层数（`1` = 只看直接子票），`"all"` = 递归到底（受容器预算熔断）。
 */
export type FrontierDepth = number | "all";

/** 缺省层数（兼容修前语义：只扫地图的直接子票）。 */
export const DEFAULT_FRONTIER_DEPTH: FrontierDepth = 1;

/**
 * `depth` 入参归一：正整数层数或 `"all"`；其余一律响亮报错（不静默钳制、不猜）。
 *
 * 为什么 fail-closed 而不是 `Math.max(1, …)`：`depth:0` / `depth:-1` / `"All"` / `"2"`
 * 都表达不了「扫几层」，静默兜成 1 会让调用方以为递归生效了 —— 那正是本票要消灭的
 * 「参数说了不算，结果看着像绿」。
 */
export function resolveFrontierDepth(raw: unknown): FrontierDepth {
	if (raw === undefined || raw === null) return DEFAULT_FRONTIER_DEPTH;
	if (raw === "all") return "all";
	if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw;
	throw new OneDevError(
		`ready: depth 只接受 >=1 的整数或 "all"（实际 ${JSON.stringify(raw)}）`,
		undefined,
		true,
		{
			code: "VALIDATION",
			hint: 'depth 省略 = 1（只扫锚点的直接子票）；depth:"all" = 递归到底（容器预算 MAX_FRONTIER_CONTAINERS，超限回 nestedContainers + budgetExhausted:true）',
		}
	);
}

/** 一个父级锚点（地图根，或递归时的容器票）。 */
interface FrontierAnchor {
	projectPath: string;
	number: number;
}

/** 深度边界上的容器票：它的子票**没有**被扫描（`depth` 用尽或预算耗尽）。 */
export interface NestedContainer {
	project: string | null;
	number: number;
	id: number;
	title: string;
	state: string;
	urlHint: string;
}

export interface FrontierWalkOptions {
	/** 扫描域项目（完整 flat projectPath）。 */
	project: string;
	/** 层级锚点；省略 = 整项目扫描（此时 `depth` 无操作）。 */
	anchor?: FrontierAnchor;
	depth: FrontierDepth;
	closedStates: readonly string[];
	blockingLinkNames: readonly string[];
	titlePrefix?: string;
	query?: string;
	/** 已归一的正整数上限（调用方负责 `Math.max(1, …)`）。 */
	limit: number;
}

export interface FrontierWalkResult {
	/** 前沿行（跨锚点合并、按 id 去重，顺序 = 服务端返回序）。 */
	rows: Issue[];
	/** 服务端返回的前沿候选行数（跨锚点求和；下推后 = 命中行数）。 */
	checked: number;
	/** 实际下潜的容器数（不含地图根）。 */
	containersScanned: number;
	/** 深度边界 / 预算边界上**未扫描**的容器票。 */
	nestedContainers: NestedContainer[];
	/** 实际扫描的层数（整项目扫描记 1）。 */
	levelsScanned: number;
	/** 任一层的前沿查询打满单页窗口 ⇒ 该层可能被截断。 */
	pageTruncated: boolean;
	/** 容器预算耗尽 ⇒ 有容器未被下潜（已在 `nestedContainers` 点名）。 */
	budgetExhausted: boolean;
}

function keyOf(projectPath: string, number: number): string {
	return `${projectPath}#${number}`;
}

function containerOf(wire: Issue, project: string): NestedContainer {
	return {
		project,
		number: wire.number,
		id: wire.id,
		title: wire.title,
		state: wire.state,
		urlHint: `${project}#${wire.number}`,
	};
}

/** 单层前沿查询：四条过滤全在服务端谓词里（与 `depth=1` 修前的 query 逐字同形）。 */
async function fetchFrontierRows(
	cli: OneDevClient,
	opts: FrontierWalkOptions,
	anchor: FrontierAnchor | undefined,
	pageSize: number
): Promise<{ rows: Issue[]; fullWindow: boolean }> {
	const query = buildReadyQuery({
		closedStates: opts.closedStates,
		blockingLinkNames: opts.blockingLinkNames,
		...(anchor ? { anchor } : {}),
		...(opts.titlePrefix ? { titlePrefix: opts.titlePrefix } : {}),
		...(opts.query ? { query: opts.query } : {}),
	});
	const { issues } = await listIssuesDetailed(cli, {
		project: opts.project,
		query,
		offset: 0,
		limit: pageSize,
	});
	return { rows: issues, fullWindow: issues.length >= pageSize };
}

/** 容器探测：该锚点下**有 Sub Issues** 的子票（结构轴，不看状态/认领人）。 */
async function fetchNestedContainers(
	cli: OneDevClient,
	opts: FrontierWalkOptions,
	anchor: FrontierAnchor
): Promise<NestedContainer[]> {
	const { issues } = await listIssuesDetailed(cli, {
		project: opts.project,
		query: buildContainerProbeQuery(anchor),
		offset: 0,
		// 容器数不会超过熔断线太多；单页窗口足够，超出的部分由预算轴兜住。
		limit: Math.min(MAX_FRONTIER_CONTAINERS + 1, ONEDEV_MAX_PAGE_SIZE),
	});
	return issues.map((wire) => containerOf(wire, opts.project));
}

/**
 * 按 `depth` 下潜并逐层收集前沿行。
 *
 * 整项目扫描（无 `anchor`）**不做**递归：那条 query 没有父级谓词，本身就是
 * 「本项目全部非终态未指派叶子」，已经把任意层级的子票都算进去了 ⇒ 递归是恒等变换。
 */
export async function walkFrontier(
	cli: OneDevClient,
	opts: FrontierWalkOptions
): Promise<FrontierWalkResult> {
	const pageSize = Math.min(opts.limit + 1, ONEDEV_MAX_PAGE_SIZE);
	const rows: Issue[] = [];
	const seen = new Set<number>();
	let checked = 0;
	let pageTruncated = false;

	const collect = (batch: readonly Issue[]): void => {
		for (const wire of batch) {
			if (seen.has(wire.id)) continue;
			seen.add(wire.id);
			rows.push(wire);
		}
	};

	if (opts.anchor === undefined) {
		const page = await fetchFrontierRows(cli, opts, undefined, pageSize);
		checked += page.rows.length;
		collect(page.rows);
		return {
			rows,
			checked,
			containersScanned: 0,
			nestedContainers: [],
			levelsScanned: 1,
			pageTruncated: page.fullWindow,
			budgetExhausted: false,
		};
	}

	const maxLevels = opts.depth === "all" ? Number.POSITIVE_INFINITY : opts.depth;
	const visited = new Set<string>([keyOf(opts.anchor.projectPath, opts.anchor.number)]);
	const boundary: NestedContainer[] = [];
	let frontierAnchors: FrontierAnchor[] = [opts.anchor];
	let containersScanned = 0;
	let levelsScanned = 0;
	let budgetExhausted = false;

	while (frontierAnchors.length > 0 && levelsScanned < maxLevels) {
		levelsScanned += 1;
		const nextAnchors: FrontierAnchor[] = [];
		const found: NestedContainer[] = [];
		for (const anchor of frontierAnchors) {
			const page = await fetchFrontierRows(cli, opts, anchor, pageSize);
			checked += page.rows.length;
			if (page.fullWindow) pageTruncated = true;
			collect(page.rows);
			for (const container of await fetchNestedContainers(cli, opts, anchor)) {
				const key = keyOf(opts.project, container.number);
				if (visited.has(key)) continue;
				visited.add(key);
				found.push(container);
			}
		}
		// 深度用尽 ⇒ 这一层发现的容器是**边界**，其下子票未扫描（显式点名，不静默）。
		if (levelsScanned >= maxLevels) {
			boundary.push(...found);
			break;
		}
		for (const container of found) {
			if (containersScanned >= MAX_FRONTIER_CONTAINERS) {
				budgetExhausted = true;
				boundary.push(container);
				continue;
			}
			containersScanned += 1;
			nextAnchors.push({ projectPath: opts.project, number: container.number });
		}
		frontierAnchors = nextAnchors;
	}

	return {
		rows,
		checked,
		containersScanned,
		nestedContainers: boundary,
		levelsScanned,
		pageTruncated,
		budgetExhausted,
	};
}
