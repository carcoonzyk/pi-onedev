/**
 * onedev_projects ops: list / get / create.
 *
 * GET  /projects?offset&count
 * GET  /projects/{id}            (numeric id only — path lookup 404s)
 * POST /projects {name,description?,codeAnalysisSetting:{},gitPackConfig:{}}
 *      -> new id. The two object fields are mandatory on OneDev 16.x even
 *      when "empty" (verified live: null -> 400 validation error).
 */

import type { OneDevClient } from "./client.js";
import { briefProject } from "./format.js";
import type { Project, ProjectBrief } from "./types.js";

export async function listProjects(
	cli: OneDevClient,
	params: { limit?: number } = {}
): Promise<ProjectBrief[]> {
	const projects = await cli.getPaged<Project>("/projects", {}, params.limit ?? 100);
	return projects.map(briefProject);
}

/** Module-level path->id memo (per client instance). */
const pathIdCache = new WeakMap<OneDevClient, Map<string, number>>();

function cacheFor(cli: OneDevClient): Map<string, number> {
	let m = pathIdCache.get(cli);
	if (!m) {
		m = new Map();
		pathIdCache.set(cli, m);
	}
	return m;
}

/**
 * Resolve a project by numeric id or path.
 * Path resolution lists projects (paged) and matches `path` exactly.
 */
export async function resolveProject(cli: OneDevClient, ref: string | number): Promise<Project> {
	if (typeof ref === "number" || /^\d+$/.test(String(ref)))
		return cli.get<Project>(`/projects/${ref}`);

	const cache = cacheFor(cli);
	const cached = cache.get(ref);
	if (cached !== undefined) return cli.get<Project>(`/projects/${cached}`);

	const all = await cli.getPaged<Project>("/projects", {}, 500);
	const hit = all.find((p) => p.path === ref || p.name === ref);
	if (!hit) throw new Error(`project "${ref}" not found (listed ${all.length} projects)`);
	cache.set(ref, hit.id);
	return hit;
}

export async function getProject(cli: OneDevClient, ref: string | number): Promise<ProjectBrief> {
	return briefProject(await resolveProject(cli, ref));
}

export async function createProject(
	cli: OneDevClient,
	params: { name: string; description?: string }
): Promise<{ id: number }> {
	const created = await cli.post("/projects", {
		name: params.name,
		description: params.description ?? "",
		codeAnalysisSetting: {},
		gitPackConfig: {},
	});
	return { id: Number(created) };
}
