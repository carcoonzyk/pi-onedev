/**
 * onedev_ready: frontier composite query for wayfinder.
 *
 * ready = non-terminal AND unassigned AND leaf-only AND (optional) inside one
 * map's sub-issue graph AND no open INCOMING blockers.
 *
 * ---------------------------------------------------------------------------
 * pi-onedev#96 — everything the server can decide rides ONE list request
 * ---------------------------------------------------------------------------
 * The pre-#96 shape did two per-candidate GETs (`/fields` + `/links`) ⇒ 2N
 * requests. Both decisions are now query clauses; the query itself (and its
 * request budget + the three live-verified grammar traps) lives in
 * `./issues/ready-query.ts` — read that module header before touching a clause.
 *
 * What is left here is what the server CANNOT decide:
 *   - empty maps: a map without children has no Sub Issues edge to filter on,
 *     so the title rule (`isWayfinderMapTitle`) stays a local, zero-HTTP filter;
 *   - the blocking filter: this instance's `Blocks` spec has no opposite name,
 *     so DSL link directionality is flattened (#87 finding 11) and `#97` owns
 *     that channel. `blockingSpecIds` therefore stays a per-candidate link scan
 *     with unchanged semantics: DIRECTIONAL, incoming-only — being the SOURCE
 *     of such a link never makes an issue not-ready (regression: pi-onedev#2).
 *
 * ---------------------------------------------------------------------------
 * pi-onedev#82 — the blocking filter is now FAIL-CLOSED
 * ---------------------------------------------------------------------------
 * Before this, an omitted `blockingSpecIds` silently SKIPPED the filter and the
 * payload still said `readyCount` / "ready frontier" — one word covering two
 * different sets, switched by an optional parameter, indistinguishable on the
 * success path. That is the 3rd recurrence of the same class (#32 / #33 both
 * closed by editing prose; the mechanism was never constrained).
 *
 * Contract now (both halves, because either alone leaves a hole):
 *   - omitted / `null` / non-array / any non-positive-integer element ⇒ throw
 *     `VALIDATION` BEFORE any HTTP (fail-closed, `err.code` is the branch key);
 *   - explicit `[]` ⇒ proceed UNFILTERED, but the payload says so twice:
 *     `blockingFilterApplied: false` (machine field) plus a `note` sentence.
 *     `readyCount` under that flag is a candidate count, never a frontier.
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { briefIssue } from "./format.js";
import { ONEDEV_MAX_PAGE_SIZE, listIssuesDetailed } from "./issues/query.js";
import {
	DEFAULT_READY_CLOSED_STATES,
	type ReadyScope,
	buildReadyQuery,
	resolveReadyScope,
} from "./issues/ready-query.js";
import { SPEC_SUB_ISSUES, isWayfinderMapTitle } from "./map-guard.js";
import type { IssueBrief, IssueLink } from "./types.js";

export { isWayfinderMapTitle, SPEC_SUB_ISSUES };
// #96 公开面保持稳定：查询构造/作用域解析搬到 issues/ready-query.ts，但仍从这里再导出。
export {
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

async function fetchIssueLinks(cli: OneDevClient, issueId: number): Promise<IssueLink[]> {
	try {
		const links = await cli.get<IssueLink[]>(`/issues/${issueId}/links`);
		return Array.isArray(links) ? links : [];
	} catch {
		return [];
	}
}

export interface ReadyIssue extends IssueBrief {
	blockedBy?: number[];
}

export interface ReadyResult {
	project: string;
	/** Echo of the map anchor the frontier was scoped to (null = project-wide scan). */
	mapRef: string | null;
	/** Rows the server returned for the frontier query (post-pushdown: rows examined === rows matched). */
	checked: number;
	readyCount: number;
	/**
	 * Effective blocking spec ids. Never `null` (pi-onedev#82): `[]` means the
	 * CALLER EXPLICITLY declared "this instance has no blocking spec" — it does
	 * not mean "we forgot to filter".
	 */
	blockingSpecIds: number[];
	/**
	 * `false` ⇒ this payload did NOT pass the blocking filter, so `readyCount` is a
	 * candidate count, not a frontier. Only reachable via an explicit `[]`
	 * (pi-onedev#82: omission throws instead of degrading silently).
	 */
	blockingFilterApplied: boolean;
	note: string | null;
	issues: ReadyIssue[];
}

/** One fail-closed shape for every `blockingSpecIds` violation (pi-onedev#82). */
function blockingSpecError(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/**
 * Resolve + validate `blockingSpecIds` (pi-onedev#82).
 *
 * Fail-closed on purpose. A missing list used to silently skip the filter; a
 * `0`/negative/fractional id would be the same bug wearing a different hat —
 * the filter "runs" but no real spec id can ever match, so it degenerates into
 * "unfiltered" while looking filtered. Both shapes throw before any HTTP, with
 * `code: "VALIDATION"` as the machine-readable branch key.
 */
export function resolveBlockingSpecIds(raw: unknown): number[] {
	if (raw === undefined || raw === null)
		throw blockingSpecError(
			"ready: 缺省 blockingSpecIds —— 拒绝返回「未过阻塞过滤」的集合却仍叫 ready/frontier（pi-onedev#82：该静默降级已复发 3 次）。请给阻塞 spec id（如 [3]），或显式传 [] 声明本实例不设阻塞 spec",
			"blockingSpecIds: [3] = 按「入边且 source 仍开放」过滤；blockingSpecIds: [] = 显式关闭过滤，返回体带 blockingFilterApplied:false（该 readyCount 不是 frontier）"
		);
	if (!Array.isArray(raw))
		throw blockingSpecError(
			`ready: blockingSpecIds 必须是数字数组（实际 ${typeof raw}）——拒绝静默当成「不过滤」`,
			"blockingSpecIds: [3]（过滤）或 []（显式关闭）；缺省/非法值一律 fail-closed"
		);
	const ids: number[] = [];
	for (const value of raw) {
		if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
			throw blockingSpecError(
				`ready: blockingSpecIds 含非法 spec id ${JSON.stringify(value)} —— 只接受正整数（0/负数/小数/字符串永远匹配不到真实 link spec，等价于「过滤器开着却一条边都比不中」= 同一种静默降级）`,
				"spec id 是实例 link spec 的数字 id（stock 1=Sub Issues / 2=Related，实例自定义见 docs/agents/issue-tracker.md）"
			);
		if (!ids.includes(value)) ids.push(value);
	}
	return ids;
}

export async function readyIssues(
	cli: OneDevClient,
	params: {
		/** Project path (full path). Optional when `mapRef` carries its own project prefix. */
		project?: string;
		/** Wayfinder map anchor, existing ref grammar (`#84` / `pi-onedev#84` / `84`). */
		mapRef?: string;
		/** link spec ids treated as "blocking". REQUIRED since pi-onedev#82: omit ⇒ VALIDATION error. */
		blockingSpecIds?: number[];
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
	// #82: throws on omission — the silent-skip branch no longer exists.
	const specIds = resolveBlockingSpecIds(params.blockingSpecIds);
	const blockingFilterApplied = specIds.length > 0;

	const readyQuery = buildReadyQuery({
		closedStates,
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
	const { issues: rows } = await listIssuesDetailed(cli, {
		project: scope.project,
		query: readyQuery,
		offset: 0,
		limit: pageSize,
	});

	const notes: string[] = [];
	if (!blockingFilterApplied)
		notes.push(
			"blockingSpecIds 显式为 [] —— 本次结果未经过阻塞过滤（blockingFilterApplied:false）：readyCount 是未过滤候选数，不是 frontier"
		);
	if (rows.length >= pageSize)
		notes.push(`结果可能被单页窗口截断：已返回 ${rows.length} 行达 count=${pageSize}`);

	const issues: ReadyIssue[] = [];
	for (const wire of rows) {
		if (issues.length >= limit) break;
		// Empty maps have no Sub Issues edge to filter on, so the title rule stays local (no HTTP).
		if (isWayfinderMapTitle(wire.title)) continue;

		// The query already guarantees emptiness; read inline when the payload carries it.
		const assignees = normalizeAssigneeField((wire as { assignees?: unknown }).assignees);

		let blockedBy: number[] | undefined;
		if (blockingFilterApplied) {
			const links = await fetchIssueLinks(cli, wire.id);
			blockedBy = await findOpenBlockers(cli, wire.id, specIds, closedStates, links);
			if (blockedBy.length > 0) continue;
		}

		issues.push({ ...briefIssue(wire, { project: scope.project, assignees }), blockedBy });
	}

	return {
		project: scope.project,
		mapRef: params.mapRef ?? null,
		checked: rows.length,
		readyCount: issues.length,
		blockingSpecIds: specIds,
		blockingFilterApplied,
		note: notes.length > 0 ? notes.join("；") : null,
		issues: params.verbose ? issues : issues.map((i) => ({ ...i, blockedBy: undefined })),
	};
}

function normalizeAssigneeField(value: unknown): string[] {
	if (typeof value === "string") return value.length > 0 ? [value] : [];
	if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
	return [];
}

/**
 * Return internal ids of STILL-OPEN issues that BLOCK `issueId` via any of
 * specIds. Incoming edges only: the issue must be link.targetId and the
 * neighbor is link.sourceId. A source-side edge means this issue blocks
 * someone else and must never mark it not-ready (issue pi-onedev#2).
 * vNext E: "open" = neighbor state NOT in closedStates (case-insensitive), so
 * custom terminal states stop blocking once configured.
 */
async function findOpenBlockers(
	cli: OneDevClient,
	issueId: number,
	specIds: number[],
	closedStates: readonly string[],
	cachedLinks?: IssueLink[]
): Promise<number[]> {
	const closedSet = new Set(closedStates.map((s) => s.trim().toLowerCase()));
	const links = cachedLinks ?? (await fetchIssueLinks(cli, issueId));
	if (!Array.isArray(links)) return [];

	const neighborIds = new Set<number>();
	for (const link of links) {
		if (!specIds.includes(link.specId)) continue;
		// Directional: only incoming edges block. If this issue is the SOURCE,
		// it blocks the other side — skip, do not treat the target as a blocker.
		if (link.targetId !== issueId) continue;
		if (link.sourceId !== issueId) neighborIds.add(link.sourceId);
	}

	const openBlockers: number[] = [];
	for (const id of neighborIds) {
		try {
			const other = await cli.get<{ id: number; state: string }>(`/issues/${id}`);
			// vNext E: multi-terminal — any non-closedStates state still blocks.
			if (!closedSet.has(other.state.trim().toLowerCase())) openBlockers.push(id);
		} catch {
			// Neighbor unreadable (permissions/deleted) — treat as not blocking.
		}
	}
	return openBlockers;
}
