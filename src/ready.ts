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
 */

import type { OneDevClient } from "./client.js";
import { briefIssue } from "./format.js";
import { ONEDEV_MAX_PAGE_SIZE, listIssuesDetailed } from "./issues/query.js";
import {
	DEFAULT_READY_CLOSED_STATES,
	type ReadyScope,
	SUB_ISSUES_LINK_NAME,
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
	blockingSpecIds: number[] | null;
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
	const specIds = params.blockingSpecIds ?? null;
	const closedStates = params.closedStates?.length
		? params.closedStates
		: DEFAULT_READY_CLOSED_STATES;
	const scope: ReadyScope = resolveReadyScope(params);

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
	if (!specIds)
		notes.push(
			"no blockingSpecIds given — blocking-dependency filter skipped (link specs are instance-configured; see IMPLEMENTATION-NOTES.md)"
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
		if (specIds && specIds.length > 0) {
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
