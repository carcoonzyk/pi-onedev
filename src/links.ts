/**
 * onedev_links ops: add / list / remove.
 *
 * POST   /issue-links   {sourceId,targetId,specId} -> new link id
 * GET    /issues/{id}/links
 * GET/DELETE /issue-links/{id}
 *
 * Direction semantics (verified on the live instance's admin settings,
 * ~administration/settings/issue-links): stock specs are
 *   - "Sub Issues" (opposite "Parent Issue"): source = parent side
 *   - "Related" (symmetric)
 * Link specs are instance-configured and NOT enumerable via REST — callers
 * pass a numeric specId; see IMPLEMENTATION-NOTES.md.
 */

import type { OneDevClient } from "./client.js";
import { parseIssueRef } from "./format.js";
import { resolveIssue } from "./issues.js";
import type { IssueLink } from "./types.js";

export async function addLink(
	cli: OneDevClient,
	params: {
		source: string;
		target: string;
		specId?: number;
		defaultProject?: string;
	}
): Promise<{ id: number; sourceId: number; targetId: number; specId: number }> {
	const specId = params.specId ?? 1; // stock instances: 1 = "Sub Issues"/"Parent Issue"
	const srcRef = parseIssueRef(params.source);
	const tgtRef = parseIssueRef(params.target);

	const src = await resolveIssue(cli, params.source, params.defaultProject);

	// Target scope: explicit project in the target ref wins, then the source's
	// project scope, then the caller's default project.
	const tgtScope = tgtRef.projectPath ?? srcRef.projectPath ?? params.defaultProject;
	const tgt = await resolveIssue(
		cli,
		tgtRef.projectPath ? params.target : `${tgtScope}#${tgtRef.number}`,
		tgtScope ?? params.defaultProject
	);

	if (src.id === tgt.id) throw new Error("cannot link an issue to itself");

	const created = await cli.post("/issue-links", {
		sourceId: src.id,
		targetId: tgt.id,
		specId,
	});
	return { id: Number(created), sourceId: src.id, targetId: tgt.id, specId };
}

export interface LinkBrief extends IssueLink {
	hint: string;
}

export async function listLinks(
	cli: OneDevClient,
	params: { ref: string; defaultProject?: string }
): Promise<LinkBrief[]> {
	const wire = await resolveIssue(cli, params.ref, params.defaultProject);
	const links = await cli.get<IssueLink[]>(`/issues/${wire.id}/links`);
	if (!Array.isArray(links)) return [];
	return links.map((l) => ({
		...l,
		hint:
			l.sourceId === wire.id
				? `this issue is the SOURCE side of spec ${l.specId}`
				: `this issue is the TARGET side of spec ${l.specId}`,
	}));
}

export async function removeLink(cli: OneDevClient, linkId: number): Promise<void> {
	await cli.del(`/issue-links/${linkId}`);
}
