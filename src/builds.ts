/**
 * onedev_builds ops: list / get / logs. (OneDev-specific; no gitea equivalent.)
 *
 * GET /builds?offset&count&query=...      (same query language family)
 * GET /builds/{id}
 * GET /builds/{id}/log?offset&count       (raw text; endpoint shape per OneDev
 *                                          docs — unverified live: the smoke
 *                                          instance has no builds yet)
 */

import type { OneDevClient } from "./client.js";
import { type BuildBrief, briefBuild } from "./format.js";
import type { Build } from "./types.js";

export async function listBuilds(
	cli: OneDevClient,
	params: { query?: string; limit?: number } = {}
): Promise<BuildBrief[]> {
	const builds = await cli.getPaged<Build>(
		"/builds",
		params.query ? { query: params.query } : {},
		params.limit ?? 50
	);
	return builds.map(briefBuild);
}

export async function getBuild(cli: OneDevClient, buildId: number): Promise<BuildBrief> {
	return briefBuild(await cli.get<Build>(`/builds/${buildId}`));
}

/** Raw build log slice (text). */
export async function getBuildLogs(
	cli: OneDevClient,
	params: { buildId: number; offset?: number; count?: number }
): Promise<string> {
	return (await cli.request("GET", `/builds/${params.buildId}/log`, {
		raw: true,
		query: { offset: params.offset ?? 0, count: params.count ?? 2000 },
	})) as string;
}
