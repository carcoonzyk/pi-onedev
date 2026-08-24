/**
 * onedev_ready: frontier composite query for wayfinder.
 *
 * ready = open AND no unclosed blocking dependencies AND unassigned.
 *
 * Implementation over live-verified endpoints:
 * 1. page GET /issues with query `"Project" is "<full path>" and "State" is
 *    "Open"` (project value must be the full path — see issues.ts)
 * 2. per candidate: GET /issues/{id}/fields -> "Assignees" must be empty
 * 3. optional blocking filter: blockingSpecIds (OneDev link specs are
 *    instance-configured and NOT enumerable via REST, so the caller supplies
 *    them). Blocking is DIRECTIONAL: only INCOMING edges count — an issue is
 *    blocked when it is the TARGET of a link via those specs whose SOURCE
 *    issue is still Open. Being the SOURCE of such a link (this issue blocks
 *    others) never makes it not-ready.
 */

import type { OneDevClient } from "./client.js";
import { briefIssue } from "./format.js";
import { listIssues } from "./issues.js";
import type { IssueBrief, IssueLink } from "./types.js";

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

export async function readyIssues(
	cli: OneDevClient,
	params: {
		project: string;
		blockingSpecIds?: number[];
		limit?: number;
		verbose?: boolean;
	}
): Promise<ReadyResult> {
	const limit = Math.max(1, params.limit ?? 50);
	const specIds = params.blockingSpecIds ?? null;

	const open = await listIssues(cli, { project: params.project, state: "Open", limit: MAX_SCAN });

	const issues: ReadyIssue[] = [];
	let note: string | null = null;
	if (!specIds)
		note =
			"no blockingSpecIds given — blocking-dependency filter skipped (link specs are instance-configured; see IMPLEMENTATION-NOTES.md)";

	for (const wire of open) {
		if (issues.length >= limit) break;

		const fields = await cli.get<Record<string, unknown>>(`/issues/${wire.id}/fields`);
		const assignees = normalizeAssigneeField(fields.Assignees);
		if (assignees.length > 0) continue; // assigned -> not ready

		let blockedBy: number[] | undefined;
		if (specIds && specIds.length > 0) {
			blockedBy = await findOpenBlockers(cli, wire.id, specIds);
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
 * Return internal ids of OPEN issues that BLOCK `issueId` via any of specIds.
 * Incoming edges only: the issue must be link.targetId and the open neighbor
 * is link.sourceId. A source-side edge means this issue blocks someone else
 * and must never mark it not-ready (issue pi-onedev#2).
 */
async function findOpenBlockers(
	cli: OneDevClient,
	issueId: number,
	specIds: number[]
): Promise<number[]> {
	const links = await cli.get<IssueLink[]>(`/issues/${issueId}/links`);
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
			if (other.state === "Open") openBlockers.push(id);
		} catch {
			// Neighbor unreadable (permissions/deleted) — treat as not blocking.
		}
	}
	return openBlockers;
}
