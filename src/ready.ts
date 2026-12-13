/**
 * onedev_frontier: composite query for wayfinder readiness (pi-onedev#214 硬改名自 onedev_ready).
 *
 * ready = non-terminal AND unassigned AND leaf-only AND (optional) inside one
 * map's sub-issue graph AND no open INCOMING blockers.
 *
 * ---------------------------------------------------------------------------
 * pi-onedev#96 + #72 — everything the server can decide rides ONE request
 * ---------------------------------------------------------------------------
 * The pre-#96 shape did two per-candidate GETs (`/fields` + `/links`) ⇒ 2N
 * requests; #96 pushed emptiness/leafhood/map-membership down, and #72 finished
 * the job by pushing the blocking axis down too, which deleted the last
 * per-candidate loop (`GET /issues/{id}/links` + `GET /issues/{id}`). The query
 * itself (and its request budget + the three live-verified grammar traps) lives
 * in `./issues/ready-query.ts` — read that module header before touching a
 * clause.
 *
 * What is left here is what the server CANNOT decide: nothing — 自 pi-onedev#153 起，
 * 「地图根节点不算可认领叶子」也下推成**字段谓词**（`not ("Type" is "map")`，
 * pi-onedev#155 起它是**唯一**一条地图排除子句），客户端只负责把行变成 brief。
 *
 * ## pi-onedev#221 —— `depth`：锚点可以下潜，`nestedContainers` 不许静默
 * 修前「地图 → 容器票 → 叶子票」两层结构**静默漏掉全部就绪叶子**（`readyCount:0`）。
 * 现在 `depth`（默认 1，`"all"` 递归到底）决定下潜层数；**非递归时若锚点下还有容器**，
 * 载荷必须给出 `nestedContainers`（带 ref/title/state）+ `note`，绝不返回「看着像空图」的空集。
 * 下潜的请求预算与逐层实现见 `issues/frontier-walk.ts`（每锚点 2 次：前沿 1 + 容器探测 1，
 * 只随容器数增长、不随票数增长）。容器探测只有**一页**（`CONTAINER_PROBE_LIMIT`）：窗口打满
 * ⇒ 该锚点进 `unnamedContainers`、`pageTruncated`/`budgetExhausted` 置真、note 点名锚点 ——
 * 「窗口正好返回一页」不等于「容器正好这么多」（W1 回修：钳位吃掉 `+1` 哨兵的那个病）。
 *
 * ## pi-onedev#153 —— 地图排除从标题改成字段
 * 旧实现用标题正则本地过滤（号称零 HTTP）。但那条正则要求标题里有字面量
 * `wayfinder: map`，对现存**全部**真地图都 MISS ⇒ 还没子票的地图根节点反过来漏进前沿；
 * 而真信号一直在字段里。现在它是 query 子句（服务端判定，仍然**恒 1 请求**），标题
 * **不再参与任何判定**。地图身份自 2026-10-26 设计变更起就只在 `Type` 里（含成员 `map`，
 * `Type` 已是多值 ChoiceField），pi-onedev#155 又把旧的复合标签兑底整条删了 ⇒ `Type`
 * 是唯一承载，不存在第二种形态。
 *
 * ---------------------------------------------------------------------------
 * pi-onedev#72 — the blocking axis is a PREDICATE, always on (supersedes #82)
 * ---------------------------------------------------------------------------
 * `#82` closed a real hole: an omitted parameter silently SKIPPED the blocking
 * filter while the payload still said `readyCount` / "ready frontier" — one word
 * covering two different sets, switched by an optional parameter and
 * indistinguishable on the success path. `#82` fixed it by making
 * `blockingSpecIds` REQUIRED (runtime hole → compile-time bar).
 *
 * `#72` removes the hole structurally instead (ruling: `#72` comment 5978):
 *
 *   - `blockingLinkNames?: string[]`, default `["Blocked By"]` — the INCOMING
 *     link name `#97` added to `Blocks`. The filter is ALWAYS ON and executed by
 *     the server, so "forgetting the parameter" is not an action that exists any
 *     more; there is no `blockingFilterApplied:false` state to disclose either.
 *   - `blockingSpecIds` is GONE (with `#82`'s required-field assertion): numeric
 *     spec ids are not expressible in the DSL (no link-spec enumeration
 *     endpoint, `/~api/link-specs` 404) ⇒ keeping both forms would be two
 *     sources of truth for one decision (`#93`/`#100` disease).
 *   - A missing link spec must NEVER degrade to "unfiltered": the server rejects
 *     the query (406 on malformed criteria; live-verified `HTTP 500 Link spec
 *     not found: <name>` for an unknown name) and we rethrow a STRUCTURED error
 *     that names the spec and points at `~administration/settings/issue-links`.
 *   - `blockedBy` (the per-candidate scan's data product) is gone as well: a
 *     single server-side predicate cannot tell WHICH neighbour blocked you, and
 *     a constant `[]` would be a field with no information — the same reasoning
 *     that removed `blockingFilterApplied`.
 *
 * Request budget: EXACTLY 1 `GET /issues`, always (see ready-query.ts header).
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { briefIssue } from "./format.js";
import { resolveBlockingLinkNames, wrapBlockingPushdownFailure } from "./issues/blocking-spec.js";
import {
	CONTAINER_PROBE_LIMIT,
	DEFAULT_FRONTIER_DEPTH,
	type FrontierDepth,
	MAX_FRONTIER_CONTAINERS,
	type NestedContainer,
	type UnnamedContainerAnchor,
	resolveFrontierDepth,
	walkFrontier,
} from "./issues/frontier-walk.js";
import {
	DEFAULT_READY_BLOCKING_LINK_NAMES,
	DEFAULT_READY_CLOSED_STATES,
	type ReadyScope,
	resolveReadyScope,
} from "./issues/ready-query.js";
import { SPEC_SUB_ISSUES } from "./map-guard.js";
import type { IssueBrief, IssueLink } from "./types.js";

export { SPEC_SUB_ISSUES };
// #96 公开面保持稳定：查询构造/作用域解析搬到 issues/ready-query.ts，但仍从这里再导出。
export {
	DEFAULT_READY_BLOCKING_LINK_NAMES,
	DEFAULT_READY_CLOSED_STATES,
	SUB_ISSUES_LINK_NAME,
	buildContainerProbeQuery,
	buildReadyQuery,
	parentAnchorClause,
	resolveReadyScope,
} from "./issues/ready-query.js";
// pi-onedev#221：递归面（`depth` 归一 / 下潜 / 容器预算）同样从既有入口再导出，
// 调用方与守卫不必知道文件搬去了 `issues/frontier-walk.ts`。
export {
	CONTAINER_PROBE_LIMIT,
	DEFAULT_FRONTIER_DEPTH,
	MAX_FRONTIER_CONTAINERS,
	resolveFrontierDepth,
	walkFrontier,
} from "./issues/frontier-walk.js";
// 阻塞名字契约（pi-onedev#221 抽出到 issues/blocking-spec.ts）仍从本入口露出：
// `test/guards/ready-blocking-filter.guard.test.ts` 与工具层都按 dist/ready.js 取。
export { resolveBlockingLinkNames, wrapBlockingPushdownFailure } from "./issues/blocking-spec.js";
export type { FrontierDepth, NestedContainer, ReadyScope, UnnamedContainerAnchor };

/**
 * Check whether links indicate this issue is a parent with Sub Issues child edges.
 * In OneDev spec 1, source is parent and target is child.
 *
 * #96: `readyIssues` no longer calls this — leaf-only moved into the query
 * (`not (has any "Sub Issues")`). Kept exported as the local-scan oracle the
 * pushdown guard reconciles the server-side hit set against (逐 id).
 */
export function hasSubIssueChildren(links: IssueLink[], issueId: number): boolean {
	return links.some(
		(l) => l?.specId === SPEC_SUB_ISSUES && l?.sourceId === issueId && l?.targetId !== issueId
	);
}

export interface ReadyIssue extends IssueBrief {}

export interface ReadyResult {
	project: string;
	/** Echo of the map anchor the frontier was scoped to (null = project-wide scan). */
	mapRef: string | null;
	/** Rows the server returned across every frontier query (post-pushdown: rows examined === rows matched; 递归时逐层求和). */
	checked: number;
	readyCount: number;
	/** Effective depth (pi-onedev#221): integer levels, or `"all"`. Echoed, never the raw input. */
	depth: FrontierDepth;
	/** How many container tickets were descended into (map root not counted). */
	containersScanned: number;
	/**
	 * Containers discovered at the depth/budget boundary whose sub-issues were NOT
	 * scanned (pi-onedev#221). Empty when `depth:"all"` finished within budget.
	 * 🔴 非空时 `readyCount` **不等于**「地图没活了」—— 见 `note`。
	 */
	nestedContainers: NestedContainer[];
	/**
	 * Effective blocking link NAMES (pi-onedev#72) — the resolved value, never the
	 * caller's raw input, so the payload states which link specs decided the
	 * frontier. There is no "filter disabled" state: the predicates are always in
	 * the query.
	 */
	blockingLinkNames: string[];
	note: string | null;
	issues: ReadyIssue[];
}

export async function readyIssues(
	cli: OneDevClient,
	params: {
		/** Project path (full path). Optional when `mapRef` carries its own project prefix. */
		project?: string;
		/** Wayfinder map anchor, existing ref grammar (`#84` / `pi-onedev#84` / `84`). */
		mapRef?: string;
		/**
		 * Link spec NAMES whose INCOMING side blocks (pi-onedev#72). Default
		 * `["Blocked By"]`; the filter is always in the query, so omission means
		 * "normal frontier", never "no filter".
		 */
		blockingLinkNames?: string[];
		/**
		 * Levels to descend below the anchor (pi-onedev#221). Default 1 = the anchor's
		 * direct children only (修前语义，兼容); `"all"` = recurse to the bottom under
		 * the container budget. 省略/非法值都不得静默兜底（见 `resolveFrontierDepth`）。
		 */
		depth?: FrontierDepth;
		limit?: number;
		verbose?: boolean;
		/** vNext E: terminal state names to EXCLUDE (tool layer injects from config). Default ["Closed"]. */
		closedStates?: string[];
		/** vNext E: optional `"Title" contains "…"` prefix filter. */
		titlePrefix?: string;
		/** vNext E: extra raw OneDev query criteria (and-appended last). */
		query?: string;
	}
): Promise<ReadyResult> {
	const limit = Math.max(1, Math.floor(params.limit ?? 50));
	const closedStates = params.closedStates?.length
		? params.closedStates
		: DEFAULT_READY_CLOSED_STATES;
	// Scope → blocking contract → depth: all three are zero-HTTP fail-fasts, and
	// scope errors are the more actionable ones when several are wrong.
	const scope: ReadyScope = resolveReadyScope(params);
	const linkNames = resolveBlockingLinkNames(params.blockingLinkNames);
	const depth = resolveFrontierDepth(params.depth);

	let walk: Awaited<ReturnType<typeof walkFrontier>>;
	try {
		walk = await walkFrontier(cli, {
			project: scope.project,
			...(scope.mapNumber !== undefined
				? { anchor: { projectPath: scope.project, number: scope.mapNumber } }
				: {}),
			depth,
			closedStates,
			blockingLinkNames: linkNames,
			...(params.titlePrefix ? { titlePrefix: params.titlePrefix } : {}),
			...(params.query ? { query: params.query } : {}),
			limit,
		});
	} catch (err) {
		throw wrapBlockingPushdownFailure(err, linkNames);
	}

	const notes: string[] = [];
	if (walk.pageTruncated)
		notes.push(
			`结果可能被单页窗口截断：前沿行或容器探测已返回达单页上限（前沿 limit=${limit}、容器探测窗口 ${CONTAINER_PROBE_LIMIT}）`
		);
	if (walk.unnamedContainers.length > 0)
		notes.push(
			`${walk.unnamedContainers
				.map((u) => u.urlHint)
				.join(
					"、"
				)} 下还有**未点名**容器（容器探测窗口 ${CONTAINER_PROBE_LIMIT} 已打满，窗口外的容器无从点名、其下子票未扫描）—— readyCount 不代表地图已空`
		);
	if (walk.nestedContainers.length > 0)
		notes.push(
			`嵌套容器 ${walk.nestedContainers.length} 个（${walk.nestedContainers
				.map((c) => c.urlHint)
				.join("、")}）的子票**未扫描**（depth=${depth}${
				walk.budgetExhausted ? `，且容器预算 ${MAX_FRONTIER_CONTAINERS} 已耗尽` : ""
			}）—— readyCount 不代表地图已空；传 depth:"all" 递归到底（Sub Issues 是 1:N，同一张票不能同时挂两级）`
		);
	if (depth !== DEFAULT_FRONTIER_DEPTH && scope.mapNumber === undefined)
		notes.push(
			`depth=${depth} 在整项目扫描下无操作：无父级锚点 ⇒ 查询本身已覆盖全部层级（含嵌套容器的子票）`
		);

	const issues: ReadyIssue[] = [];
	for (const wire of walk.rows) {
		if (issues.length >= limit) {
			notes.push(`ready 已达 limit=${limit}，其余就绪票未列出`);
			break;
		}
		// 地图排除已在**服务端**完成（`not ("Type" is "map")`，见 issues/ready-query.ts）：
		// 本地不再看标题——那是 #153 修掉的那个病；也不再看任何旧标签字段（#155 已退役）。
		// 🔴 不投影认领人（pi-onedev#206 §1 / #201 回修 B3）：frontier 行的 assignees 曾**恒 []**
		// （查询本身就是 `assignees is empty`），是同一事实的第二表示。认领人只从字段面读。
		issues.push(briefIssue(wire, { project: scope.project }));
	}

	return {
		project: scope.project,
		mapRef: params.mapRef ?? null,
		checked: walk.checked,
		readyCount: issues.length,
		depth,
		containersScanned: walk.containersScanned,
		nestedContainers: walk.nestedContainers,
		blockingLinkNames: linkNames,
		note: notes.length > 0 ? notes.join("；") : null,
		issues,
	};
}
