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
import { ONEDEV_MAX_PAGE_SIZE, listIssuesDetailed } from "./issues/query.js";
import {
	DEFAULT_READY_BLOCKING_LINK_NAMES,
	DEFAULT_READY_CLOSED_STATES,
	type ReadyScope,
	buildReadyQuery,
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
	buildReadyQuery,
	resolveReadyScope,
} from "./issues/ready-query.js";
export type { ReadyScope };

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
	/** Rows the server returned for the frontier query (post-pushdown: rows examined === rows matched, minus the local map-title rule). */
	checked: number;
	readyCount: number;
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

/** One fail-closed shape for every `blockingLinkNames` violation (pi-onedev#72). */
function blockingLinkError(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/**
 * Resolve + validate `blockingLinkNames` (pi-onedev#72).
 *
 * Omitted / `null` ⇒ the default (`["Blocked By"]`), because the filter being
 * always-on is the whole point: "no parameter" must mean "the normal frontier",
 * never "no filter".
 *
 * Everything else that cannot name a real link spec throws BEFORE any HTTP:
 *   - not an array (`"Blocked By"`, a number …);
 *   - an empty array — this is the OLD `#82` escape hatch ("explicitly disable
 *     the filter") wearing a new type; there is no unfiltered frontier any more,
 *     so it is a validation error rather than a silent degradation;
 *   - an element that is not a non-empty string (numbers were the old spec-id
 *     form; blank names can never match a spec).
 */
export function resolveBlockingLinkNames(raw: unknown): string[] {
	if (raw === undefined || raw === null) return [...DEFAULT_READY_BLOCKING_LINK_NAMES];
	if (!Array.isArray(raw))
		throw blockingLinkError(
			`ready: blockingLinkNames 必须是 link spec 名字数组（实际 ${typeof raw}）——拒绝静默当成「不过滤」`,
			'blockingLinkNames: ["Blocked By"]（默认，按入边过滤）；本实例若用别的名字，传该名字数组；不允许用 [] 关闭过滤（pi-onedev#72：过滤恒开）'
		);
	if (raw.length === 0)
		throw blockingLinkError(
			'ready: blockingLinkNames 为空数组 —— 那就是「关闭阻塞过滤」，而 pi-onedev#72 起该状态已不存在（下推后过滤恒开，未过滤集合不能再叫 frontier）。请给名字（默认 ["Blocked By"]）',
			'blockingLinkNames: ["Blocked By"] = 按「入边邻居仍开放」过滤；若本实例的阻塞 spec 叫别的名字，传真实名字'
		);
	const names: string[] = [];
	for (const value of raw) {
		if (typeof value !== "string" || value.trim().length === 0)
			throw blockingLinkError(
				`ready: blockingLinkNames 含非法 link spec 名 ${JSON.stringify(value)} —— 只接受非空字符串（数字是已删除的 spec-id 形态；OneDev DSL 只吃名字，空名永远匹配不到 spec）`,
				'blockingLinkNames: ["Blocked By"]；名字以 ~administration/settings/issue-links 里的 link spec 名为准'
			);
		const name = value.trim();
		if (!names.includes(name)) names.push(name);
	}
	return names;
}

/** Live-verified unknown-link-name text (OneDev 500 `Link spec not found: <name>`). */
const LINK_SPEC_MISSING_RE = /link spec not found|unknown link spec/i;

/**
 * Turn a rejected frontier query into a STRUCTURED, actionable error
 * (pi-onedev#72 ruling 3: never degrade to an unfiltered set).
 *
 * Two upstream shapes are covered because the instance can answer either:
 *   - 406 — a malformed criterion (this is what `#72` comment 5978 recorded for
 *     an unknown link name);
 *   - `HTTP 500 … Link spec not found: <name>` — what this instance actually
 *     returns today for a name that is not configured (live-verified).
 *
 * Anything else is rethrown unchanged: a 401 or a network failure must not be
 * dressed up as "your link spec is missing".
 */
export function wrapBlockingPushdownFailure(err: unknown, linkNames: readonly string[]): Error {
	const status = err instanceof OneDevError ? err.status : undefined;
	const raw = err instanceof Error ? err.message : String(err);
	// 非本诉求的失败原样返回（身份不变 ⇒ OneDevError 的 status/code 仍可被信封使用）。
	if (status !== 406 && !LINK_SPEC_MISSING_RE.test(raw))
		return err instanceof Error ? err : new Error(String(err));
	const names = linkNames.map((n) => `「${n}」`).join("、");
	return new OneDevError(
		`ready: 阻塞谓词下推被服务端拒绝 —— 本实例很可能没有配置 link spec ${names}（OneDev DSL 只认 link 名字，查不到该名字就报错）。原始错误: ${raw}`,
		status,
		true,
		{
			code: "VALIDATION",
			hint: `到 ~administration/settings/issue-links 配置名为 ${names} 的 link spec（pi-onedev#97：Blocks 的 opposite 名必须是 Blocked By，且勾 Asymmetric），或用 blockingLinkNames 指向本实例真实存在的阻塞 link 名；本工具不会退回未过滤集合`,
		}
	);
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
	// Scope first, then the blocking contract: both are zero-HTTP fail-fasts, and
	// scope errors are the more actionable ones when both are wrong.
	const scope: ReadyScope = resolveReadyScope(params);
	const linkNames = resolveBlockingLinkNames(params.blockingLinkNames);

	const readyQuery = buildReadyQuery({
		closedStates,
		blockingLinkNames: linkNames,
		...(scope.mapNumber !== undefined
			? { map: { projectPath: scope.project, number: scope.mapNumber } }
			: {}),
		...(params.titlePrefix ? { titlePrefix: params.titlePrefix } : {}),
		...(params.query ? { query: params.query } : {}),
	});

	// ONE request: the single-page window (`offset` path) never pages, so the
	// bound stays 1 regardless of how many rows match (see ready-query.ts header).
	// `limit + 1` rows are requested so truncation is provable rather than guessed.
	const pageSize = Math.min(limit + 1, ONEDEV_MAX_PAGE_SIZE);
	let rows: Awaited<ReturnType<typeof listIssuesDetailed>>["issues"];
	try {
		({ issues: rows } = await listIssuesDetailed(cli, {
			project: scope.project,
			query: readyQuery,
			offset: 0,
			limit: pageSize,
		}));
	} catch (err) {
		throw wrapBlockingPushdownFailure(err, linkNames);
	}

	const notes: string[] = [];
	if (rows.length >= pageSize)
		notes.push(`结果可能被单页窗口截断：已返回 ${rows.length} 行达 count=${pageSize}`);

	const issues: ReadyIssue[] = [];
	for (const wire of rows) {
		if (issues.length >= limit) break;
		// 地图排除已在**服务端**完成（`not ("Type" is "map")`，见 issues/ready-query.ts）：
		// 本地不再看标题——那是 #153 修掉的那个病；也不再看任何旧标签字段（#155 已退役）。
		// The query already guarantees emptiness; read inline when the payload carries it.
		const assignees = normalizeAssigneeField((wire as { assignees?: unknown }).assignees);
		issues.push(briefIssue(wire, { project: scope.project, assignees }));
	}

	return {
		project: scope.project,
		mapRef: params.mapRef ?? null,
		checked: rows.length,
		readyCount: issues.length,
		blockingLinkNames: linkNames,
		note: notes.length > 0 ? notes.join("；") : null,
		issues,
	};
}

function normalizeAssigneeField(value: unknown): string[] {
	if (typeof value === "string") return value.length > 0 ? [value] : [];
	if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
	return [];
}
