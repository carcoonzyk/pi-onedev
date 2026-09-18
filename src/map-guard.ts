/**
 * Map Guard: protects Wayfinder map issues from being inadvertently closed
 * by OneDev server-side workflow rules when all Sub Issues are closed.
 *
 * Spec:
 * 1. When child issues linked via specId 1 (Sub Issues) are closed:
 * 2. If the parent issue title matches Wayfinder map naming convention
 *    (/(?:^|\[|\b)wayfinder:\s*map(?:\b|\]|\s|$)/i);
 * 3. And the caller did not include the map itself in the close list (and closeMap !== true);
 * 4. And the parent map is currently in a Closed state (auto-closed by OneDev workflow);
 * 5. pi-onedev automatically reopens the parent map and reports it in the hint:
 *    "[Map Guard] 检测到父级地图 ${mapRef} 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态"
 */

import type { OneDevClient } from "./client.js";
import { parseIssueRef } from "./format.js";
import { resolveProject } from "./projects.js";
import type { Issue, IssueLink } from "./types.js";

/** Stock OneDev spec 1: Sub Issues (source=parent, target=child) */
export const SPEC_SUB_ISSUES = 1;

/** Check whether an issue title identifies it as a Wayfinder map. */
export function isWayfinderMapTitle(title?: string | null): boolean {
	return typeof title === "string" && /(?:^|\[|\b)wayfinder:\s*map(?:\b|\]|\s|$)/i.test(title);
}

/** Check whether a state string matches any of the configured closed states (case-insensitive). */
export function isClosedState(
	state?: string | null,
	closedStates: readonly string[] = ["Closed"]
): boolean {
	if (!state) return false;
	const norm = state.trim().toLowerCase();
	return closedStates.some((s) => (s ?? "").trim().toLowerCase() === norm);
}

/**
 * Fetch issue links; gracefully degrades to [] on error (e.g. 404 or network).
 */
export async function fetchIssueLinks(cli: OneDevClient, issueId: number): Promise<IssueLink[]> {
	try {
		const links = await cli.get<IssueLink[]>(`/issues/${issueId}/links`);
		return Array.isArray(links) ? links : [];
	} catch {
		return [];
	}
}

/**
 * Fetch wire issue by internal id; null on error / 404.
 */
export async function fetchIssueById(cli: OneDevClient, issueId: number): Promise<Issue | null> {
	try {
		const wire = await cli.get<Issue>(`/issues/${issueId}`);
		return wire && typeof wire.id === "number" ? wire : null;
	} catch {
		return null;
	}
}

/**
 * Resolve project path for a numeric project id (undefined when unresolvable).
 */
export async function pathOfProjectId(
	cli: OneDevClient,
	projectId: number
): Promise<string | undefined> {
	try {
		return (await resolveProject(cli, projectId)).path;
	} catch {
		return undefined;
	}
}

/**
 * Check whether the map was explicitly targeted in caller's requested close refs.
 */
export function isMapInCloseList(
	map: Issue,
	mapProjectPath: string | undefined,
	refs: readonly string[],
	targetIds: ReadonlySet<number>,
	defaultProject?: string
): boolean {
	if (targetIds.has(map.id)) return true;
	for (const rawRef of refs) {
		try {
			const parsed = parseIssueRef(rawRef);
			if (parsed.number === map.number) {
				const refProject = parsed.projectPath ?? defaultProject;
				if (!refProject || !mapProjectPath || refProject === mapProjectPath) {
					return true;
				}
			}
		} catch {
			// ignore unparseable refs
		}
	}
	return false;
}

export interface MapGuardOptions {
	/** When true, allows closing maps without auto-reopening. Default false. */
	closeMap?: boolean;
	/** Reopen target state. Default "Open". */
	reopenState?: string;
	/** Terminal states considered "Closed". Default ["Closed"]. */
	closedStates?: readonly string[];
	/** Fallback default project for parsing bare refs. */
	defaultProject?: string;
}

export interface MapGuardResult {
	revivedMaps: string[];
	hint?: string;
}

/**
 * Collect unique parent issue IDs from closed child issues linked via SPEC_SUB_ISSUES.
 */
export async function collectParentIds(
	cli: OneDevClient,
	closedIssues: readonly { id: number }[]
): Promise<Set<number>> {
	const parentIds = new Set<number>();
	for (const issue of closedIssues) {
		const links = await fetchIssueLinks(cli, issue.id);
		for (const link of links) {
			if (
				link?.specId === SPEC_SUB_ISSUES &&
				link?.targetId === issue.id &&
				link?.sourceId !== issue.id
			) {
				parentIds.add(link.sourceId);
			}
		}
	}
	return parentIds;
}

/**
 * Attempt to revive a single parent issue if it is a Closed Wayfinder map not in the close list.
 * Returns the formatted mapRef on successful revival, or null if skipped/failed.
 */
export async function tryReviveParentMap(
	cli: OneDevClient,
	parentId: number,
	refs: readonly string[],
	targetIds: ReadonlySet<number>,
	opts: MapGuardOptions
): Promise<string | null> {
	const parent = await fetchIssueById(cli, parentId);
	if (!parent || !isWayfinderMapTitle(parent.title)) {
		return null;
	}

	const pid = parent.projectId ?? parent.project;
	const projectPath = typeof pid === "number" ? await pathOfProjectId(cli, pid) : undefined;

	if (isMapInCloseList(parent, projectPath, refs, targetIds, opts.defaultProject)) {
		return null;
	}

	const closedStates = opts.closedStates?.length ? opts.closedStates : ["Closed"];
	if (!isClosedState(parent.state, closedStates)) {
		return null;
	}

	const reopenTarget = opts.reopenState ?? "Open";
	try {
		await cli.post(`/issues/${parent.id}/state-transitions`, {
			state: reopenTarget,
			fields: {},
		});
		return projectPath ? `${projectPath}#${parent.number}` : `#${parent.number}`;
	} catch {
		return null;
	}
}

/**
 * Perform Map Guard inspection and revival after closing sub-issues.
 */
export async function guardWayfinderMaps(
	cli: OneDevClient,
	closedIssues: readonly { id: number; number?: number }[],
	refs: readonly string[],
	opts: MapGuardOptions = {}
): Promise<MapGuardResult> {
	if (opts.closeMap || closedIssues.length === 0) {
		return { revivedMaps: [] };
	}

	const parentIds = await collectParentIds(cli, closedIssues);
	if (parentIds.size === 0) {
		return { revivedMaps: [] };
	}

	const targetIds = new Set(closedIssues.map((i) => i.id));
	const revivedMaps: string[] = [];

	for (const parentId of parentIds) {
		const revived = await tryReviveParentMap(cli, parentId, refs, targetIds, opts);
		if (revived) {
			revivedMaps.push(revived);
		}
	}

	if (revivedMaps.length > 0) {
		const mapRefText = revivedMaps.join(", ");
		const hint = `[Map Guard] 检测到父级地图 ${mapRefText} 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态`;
		return { revivedMaps, hint };
	}

	return { revivedMaps: [] };
}
