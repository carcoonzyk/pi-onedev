/**
 * onedev_search ops: issue search using the OneDev query language.
 *
 * GET /issues?offset&count&query=<raw query>
 * The caller supplies the raw criteria (OneDev syntax, e.g.
 * `"State" is "Open" and "Title" contains "fix"` — field names AND values
 * need double quotes). Optional project scope is applied client-side via
 * listIssues (the /issues endpoint has no working project filter).
 */

import type { OneDevClient } from "./client.js";
import { briefIssue } from "./format.js";
import { type ListIssuesOpts, listIssues } from "./issues.js";
import type { IssueBrief } from "./types.js";

export interface SearchOpts extends ListIssuesOpts {
	/** Raw OneDev query criteria. */
	q: string;
}

export async function searchIssues(
	cli: OneDevClient,
	opts: SearchOpts
): Promise<{ count: number; issues: IssueBrief[] }> {
	const wires = await listIssues(cli, { ...opts, query: opts.q });
	return {
		count: wires.length,
		issues: wires.map((w) => briefIssue(w, { project: opts.project ?? null })),
	};
}
