/**
 * onedev_comments ops: add / list.
 * POST /issue-comments {issueId,userId,content} -> new comment id
 * GET  /issues/{id}/comments
 * (userId is required in practice by OneDev 16.x — we use the account's own id.)
 */

import type { OneDevClient } from "./client.js";
import { type CommentBrief, briefComment } from "./format.js";
import { resolveIssue } from "./issues.js";

export async function addComment(
	cli: OneDevClient,
	params: { ref: string; content: string; defaultProject?: string }
): Promise<{ id: number; issue: number }> {
	const me = await cli.me();
	const wire = await resolveIssue(cli, params.ref, params.defaultProject);
	const created = await cli.post("/issue-comments", {
		issueId: wire.id,
		userId: me.id,
		content: params.content,
	});
	return { id: Number(created), issue: wire.number };
}

export async function listComments(
	cli: OneDevClient,
	params: { ref: string; limit?: number; defaultProject?: string }
): Promise<CommentBrief[]> {
	const wire = await resolveIssue(cli, params.ref, params.defaultProject);
	const comments = await cli.get<IssueCommentRaw[]>(`/issues/${wire.id}/comments`);
	if (!Array.isArray(comments)) return [];
	return comments.slice(0, params.limit ?? 50).map((c) => briefComment(c));
}

interface IssueCommentRaw {
	id: number;
	userId?: number;
	content: string;
	date?: string;
}
