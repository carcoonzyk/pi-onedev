/**
 * onedev_pulls ops: list / get (read-only in v1).
 *
 * GET /pulls?offset&count&query=...
 * GET /pulls/{id}   (internal id; numbers are per-project)
 */

import type { OneDevClient } from "./client.js";
import { type PullBrief, briefPull } from "./format.js";
import type { PullRequest } from "./types.js";

export async function listPulls(
	cli: OneDevClient,
	params: { query?: string; limit?: number } = {}
): Promise<PullBrief[]> {
	const pulls = await cli.getPaged<PullRequest>(
		"/pulls",
		params.query ? { query: params.query } : {},
		params.limit ?? 50
	);
	return pulls.map(briefPull);
}

export async function getPull(cli: OneDevClient, pullId: number): Promise<PullBrief> {
	return briefPull(await cli.get<PullRequest>(`/pulls/${pullId}`));
}
