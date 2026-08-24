/**
 * onedev_iterations ops (v2 candidate, READ-ONLY): list / get.
 *
 * REST endpoints — source-verified in OneDev server-core
 * (数据库/onedev server-core/src/main/java/io/onedev/server/rest/resource):
 *   - GET /projects/{projectId}/iterations?offset&count&name&startBefore&
 *        startAfter&dueBefore&dueAfter&closed
 *        (ProjectResource.queryIterations, @Api order=750)
 *        Lists iterations in the project hierarchy (self + ancestors).
 *        `name` is a case-insensitive LIKE (supports `*`/`%` wildcards).
 *        `startBefore/After` and `dueBefore/After` are ISO-8601 dates.
 *   - GET /iterations/{iterationId}
 *        (IterationResource.getIteration, @Api order=100)
 *        Single iteration by its GLOBAL numeric id.
 *
 * No create/update/delete here — this is the read-only v2 candidate for
 * wayfinder (discover iterations/boards and inspect one by id).
 *
 * Wire fields (io.onedev.server.model.Iteration):
 *   id, name, description, startDay, dueDay, closed, project(nested)
 * startDay/dueDay are EPOCH DAYS (Long), NOT epoch millis — keep them raw so
 * wayfinder can compare/convert with an explicit timezone decision.
 */

import { OneDevError } from "./client.js";
import type { OneDevClient } from "./client.js";
import { translateError } from "./errors.js";
import { resolveProject } from "./projects.js";
import type { Iteration, IterationBrief, Project } from "./types.js";

export interface ListIterationsOpts {
	/** Project path or numeric id whose iteration hierarchy to scan. */
	project: string | number;
	/** Case-insensitive name filter (server expands `*`/`%` to a wildcard). */
	name?: string;
	/** Filter by closed state (server applies `closed = ?`). */
	closed?: boolean;
	/** ISO-8601 date: iteration starts on/before this day. */
	startBefore?: string;
	/** ISO-8601 date: iteration starts on/after this day. */
	startAfter?: string;
	/** ISO-8601 date: iteration is due on/before this day. */
	dueBefore?: string;
	/** ISO-8601 date: iteration is due on/after this day. */
	dueAfter?: string;
	limit?: number;
	offset?: number;
}

/**
 * List iterations in a project's hierarchy (read-only).
 * Resolves the project path/id, then pages GET /projects/{id}/iterations.
 */
export async function listIterations(
	cli: OneDevClient,
	opts: ListIterationsOpts
): Promise<Iteration[]> {
	try {
		const project = await resolveProject(cli, opts.project);
		const query: Record<string, string | number | undefined> = {};
		if (opts.name !== undefined) query.name = opts.name;
		if (opts.closed !== undefined) query.closed = String(opts.closed);
		if (opts.startBefore !== undefined) query.startBefore = opts.startBefore;
		if (opts.startAfter !== undefined) query.startAfter = opts.startAfter;
		if (opts.dueBefore !== undefined) query.dueBefore = opts.dueBefore;
		if (opts.dueAfter !== undefined) query.dueAfter = opts.dueAfter;
		if (opts.offset !== undefined) {
			return await cli.get<Iteration[]>(`/projects/${project.id}/iterations`, {
				offset: opts.offset,
				count: opts.limit ?? 100,
				...query,
			});
		}
		return await cli.getPaged<Iteration>(
			`/projects/${project.id}/iterations`,
			query,
			opts.limit ?? 100
		);
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}

/** Get a single iteration by its global id (read-only). */
export async function getIteration(cli: OneDevClient, iterationId: number): Promise<Iteration> {
	try {
		return await cli.get<Iteration>(`/iterations/${iterationId}`);
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}

/** Trim the wire into the brief view (SPEC "输出精简"). */
export function briefIteration(wire: Iteration): IterationBrief {
	const proj = wire.project as Project | undefined;
	return {
		id: wire.id,
		name: wire.name,
		description: wire.description ?? null,
		closed: wire.closed,
		startDay: wire.startDay ?? null,
		dueDay: wire.dueDay ?? null,
		project: proj ? { id: proj.id, path: proj.path } : null,
	};
}
