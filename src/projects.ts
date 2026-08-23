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
import { withFoolproof } from "./errors.js";
import { briefProject, normalizeProjectPath } from "./format.js";
import type { Project, ProjectBrief } from "./types.js";

export async function listProjects(
	cli: OneDevClient,
	params: { limit?: number } = {}
): Promise<ProjectBrief[]> {
	return withFoolproof(async () => {
		const projects = await cli.getPaged<Project>("/projects", {}, params.limit ?? 100);
		return projects.map((p) => briefProject(p, cli.server));
	});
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
	return withFoolproof(async () => {
		if (typeof ref === "number" || /^\d+$/.test(String(ref)))
			return cli.get<Project>(`/projects/${ref}`);

		const normalized = normalizeProjectPath(String(ref));
		const cache = cacheFor(cli);
		const cached = cache.get(normalized);
		if (cached !== undefined) return cli.get<Project>(`/projects/${cached}`);

		const all = await cli.getPaged<Project>("/projects", {}, 500);
		const hit = all.find(
			(p) => p.path === normalized || p.path === ref || p.name === ref || p.name === normalized
		);
		if (!hit) throw new Error(`project "${ref}" not found (listed ${all.length} projects)`);
		cache.set(normalized, hit.id);
		return hit;
	});
}

export async function getProject(cli: OneDevClient, ref: string | number): Promise<ProjectBrief> {
	const wire = await resolveProject(cli, ref);
	return briefProject(wire, cli.server);
}

/** Default group auto-invited to new projects. */
const DEFAULT_INVITE_GROUP = "pi-agents";
const DEFAULT_INVITE_ROLE_ID = 3; // Code Writer

/** Resolve a group id by name (paged scan, memoised per client). */
const groupIdCache = new WeakMap<OneDevClient, Map<string, number>>();
async function resolveGroupId(cli: OneDevClient, name: string): Promise<number | undefined> {
	let m = groupIdCache.get(cli);
	if (!m) {
		m = new Map();
		groupIdCache.set(cli, m);
	}
	if (m.has(name)) return m.get(name);
	const groups = await cli.getPaged<{ id: number; name: string }>("/groups", {}, 200);
	const hit = groups.find((g) => g.name === name);
	if (hit) {
		m.set(name, hit.id);
		return hit.id;
	}
	return undefined;
}

/**
 * Grant a group a role on a project via GroupAuthorization.
 * POST /group-authorizations { projectId, groupId, roleId }
 */
async function addGroupAuth(
	cli: OneDevClient,
	projectId: number,
	groupName: string,
	roleId: number
): Promise<void> {
	const groupId = await resolveGroupId(cli, groupName);
	if (groupId === undefined) return; // group not found, skip silently
	await cli.post("/group-authorizations", {
		projectId,
		groupId,
		roleId,
	});
}

export async function createProject(
	cli: OneDevClient,
	params: {
		name: string;
		description?: string;
		autoInvite?: { groups?: string[] };
	}
): Promise<{
	id: number;
	path: string;
	cloneUrl: string | null;
	sshUrl: string | null;
	webUrl: string | null;
}> {
	return withFoolproof(async () => {
		const normalizedName = normalizeProjectPath(params.name);
		const created = await cli.post("/projects", {
			name: normalizedName,
			description: params.description ?? "",
			codeAnalysisSetting: {},
			gitPackConfig: {},
		});
		const projectId = Number(created);

		// Auto-grant group access (defaults to pi-agents with Code Writer role)
		const groups = params.autoInvite?.groups ?? [DEFAULT_INVITE_GROUP];
		for (const g of groups) {
			await addGroupAuth(cli, projectId, g, DEFAULT_INVITE_ROLE_ID);
		}

		// Derive foolproof URLs immediately (also fetch brief for canonical path)
		let webUrl: string | null = null;
		let cloneUrl: string | null = null;
		let sshUrl: string | null = null;
		let canonicalPath = normalizedName;
		try {
			const brief = briefProject(await cli.get<Project>(`/projects/${projectId}`), cli.server);
			canonicalPath = brief.path;
			webUrl = brief.webUrl;
			cloneUrl = brief.cloneUrl;
			sshUrl = brief.sshUrl;
		} catch {
			const { projectUrls } = await import("./format.js");
			const urls = projectUrls(cli.server, normalizedName);
			webUrl = urls.webUrl;
			cloneUrl = urls.cloneUrl;
			sshUrl = urls.sshUrl;
		}
		return { id: projectId, path: canonicalPath, cloneUrl, sshUrl, webUrl };
	});
}
