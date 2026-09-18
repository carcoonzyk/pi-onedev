/**
 * onedev_ready: frontier composite query for wayfinder.
 *
 * ready = not-in-any-terminal-state AND no unclosed blocking dependencies AND
 * unassigned AND leaf-only (excludes wayfinder maps / parent issues with Sub Issues).
 *
 * Implementation over live-verified endpoints:
 * 1. page GET /issues with query `"Project" is "<full path>"` + a `"State" is
 *    not "<X>"` and-chain over closedStates (vNext E; default ["Closed"],
 *    multi-terminal instance states configurable) + optional `"Title" contains
 *    "<titlePrefix>"` + optional caller query passthrough — values escaped via
 *    qv() (project value must be the full path — see issues.ts)
 * 2. per candidate:
 *    - exclude wayfinder maps by title (e.g. "wayfinder:map")
 *    - GET /issues/{id}/fields -> "Assignees" must be empty
 *    - GET /issues/{id}/links -> exclude parent issues with spec 1 Sub Issues child edges
 * 3. optional blocking filter: blockingSpecIds (OneDev link specs are
 *    instance-configured and NOT enumerable via REST, so the caller supplies
 *    them). Blocking is DIRECTIONAL: only INCOMING edges count — an issue is
 *    blocked when it is the TARGET of a link via those specs whose SOURCE
 *    issue is still open (NOT in any configured terminal state). Being the
 *    SOURCE of such a link (this issue blocks others) never makes it not-ready.
 */

import type { OneDevClient } from "./client.js";
import { briefIssue, qv } from "./format.js";
import { listIssues } from "./issues.js";
import type { IssueBrief, IssueLink } from "./types.js";

/** vNext E fallback when the tool layer passes no config-derived list. */
export const DEFAULT_READY_CLOSED_STATES = ["Closed"];

/** Stock OneDev spec 1: Sub Issues (source=parent, target=child) */
export const SPEC_SUB_ISSUES = 1;

/**
 * Check whether an issue title identifies it as a wayfinder map root issue.
 * Matches `wayfinder:map`, `[wayfinder:map]`, `wayfinder: map`, etc. (case-insensitive).
 */
export function isWayfinderMapTitle(title: string): boolean {
	return /(?:^|\[|\b)wayfinder:\s*map(?:\b|\]|\s|$)/i.test(title);
}

/**
 * Check whether links indicate this issue is a parent with Sub Issues child edges.
 * In OneDev spec 1, source is parent and target is child.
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
	checked: number;
	readyCount: number;
	blockingSpecIds: number[] | null;
	note: string | null;
	issues: ReadyIssue[];
}

const MAX_SCAN = 500;

/**
 * vNext E: compose the non-Project part of the ready query.
 * Per-terminal-state `"State" is not "<X>"` and-chain, then the optional title
 * prefix filter, then any raw caller query verbatim (last, wins precedence on
 * collision). All injected values pass through qv() escaping.
 */
export function buildReadyQuery(params: {
	closedStates: readonly string[];
	titlePrefix?: string;
	query?: string;
}): string {
	const parts: string[] = [];
	for (const cs of params.closedStates) parts.push(`"State" is not ${qv(cs)}`);
	if (params.titlePrefix && params.titlePrefix.length > 0)
		parts.push(`"Title" contains ${qv(params.titlePrefix)}`);
	if (params.query && params.query.length > 0) parts.push(params.query);
	return parts.join(" and ");
}

export async function readyIssues(
	cli: OneDevClient,
	params: {
		project: string;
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
	const limit = Math.max(1, params.limit ?? 50);
	const specIds = params.blockingSpecIds ?? null;
	const closedStates = params.closedStates?.length
		? params.closedStates
		: DEFAULT_READY_CLOSED_STATES;

	const readyQuery = buildReadyQuery({
		closedStates,
		titlePrefix: params.titlePrefix,
		query: params.query,
	});
	const open = await listIssues(cli, {
		project: params.project,
		...(readyQuery.length > 0 ? { query: readyQuery } : {}),
		limit: MAX_SCAN,
	});

	const issues: ReadyIssue[] = [];
	let note: string | null = null;
	if (!specIds)
		note =
			"no blockingSpecIds given — blocking-dependency filter skipped (link specs are instance-configured; see IMPLEMENTATION-NOTES.md)";

	for (const wire of open) {
		if (issues.length >= limit) break;

		// Exclude map root issues by title
		if (isWayfinderMapTitle(wire.title)) continue;

		const fields = await cli.get<Record<string, unknown>>(`/issues/${wire.id}/fields`);
		const assignees = normalizeAssigneeField(fields.Assignees);
		if (assignees.length > 0) continue; // assigned -> not ready

		// Fetch links to check for Sub Issues child edges and blockers
		const links = await fetchIssueLinks(cli, wire.id);

		// Exclude parent issues with Sub Issues child edges (non-leaf issues)
		if (hasSubIssueChildren(links, wire.id)) continue;

		let blockedBy: number[] | undefined;
		if (specIds && specIds.length > 0) {
			blockedBy = await findOpenBlockers(cli, wire.id, specIds, closedStates, links);
			if (blockedBy.length > 0) continue;
		}

		issues.push({ ...briefIssue(wire, { project: params.project, assignees }), blockedBy });
	}

	return {
		project: params.project,
		checked: open.length,
		readyCount: issues.length,
		blockingSpecIds: specIds,
		note,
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
