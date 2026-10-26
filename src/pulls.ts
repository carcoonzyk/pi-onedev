/**
 * onedev_pulls ops: list / get (read-only in v1).
 *
 * GET /pulls?offset&count&query=...
 * GET /pulls/{id}   (internal id; numbers are per-project)
 */

import type { OneDevClient } from "./client.js";
import { type PullBrief, briefPull } from "./format.js";
import type { ListCompleteness } from "./list-envelope.js";
import type { PullRequest } from "./types.js";

/**
 * PR 列表（pi-onedev#112）：返回体带完整性三件套 `{returned, truncated, nextOffset}`。
 * 改造前是**裸数组** —— 调用方无法回答"这是不是全集"，只能靠数长度猜（这正是本票要治的病）。
 */
export interface PullListResult extends ListCompleteness {
	pulls: PullBrief[];
}

export async function listPulls(
	cli: OneDevClient,
	params: { query?: string; limit?: number } = {}
): Promise<PullListResult> {
	const paged = await cli.getPagedResult<PullRequest>(
		"/pulls",
		params.query ? { query: params.query } : {},
		params.limit ?? 50
	);
	return { ...paged.completeness, pulls: paged.items.map(briefPull) };
}

export async function getPull(cli: OneDevClient, pullId: number): Promise<PullBrief> {
	return briefPull(await cli.get<PullRequest>(`/pulls/${pullId}`));
}
