/**
 * onedev_comments ops: add / list.
 * POST /issue-comments {issueId,userId,content} -> new comment id
 * GET  /issues/{id}/comments
 * (userId is required in practice by OneDev 16.x — we use the account's own id.)
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { batchItemError, translateError } from "./errors.js";
import { type CommentBrief, briefComment } from "./format.js";
import { issueOpBrief, resolveIssue } from "./issues.js";
import { analyzeAndFix, combineHygiene } from "./text-hygiene.js";
import type { OpBrief } from "./types.js";

/**
 * Add a comment. Content passes through text-hygiene before the REST call:
 * literal escapes auto-fixed (code spans untouched), mojibake only warned
 * about. Notices ride back as `hygiene` (omitted when clean).
 *
 * #5 unified brief: the response also carries the TARGET issue's op brief
 * (ref/number/state/title/urlHint/webUrl/oneLiner) so callers chain without
 * re-querying; legacy `{ id, issue }` fields are preserved (`id` = comment id,
 * `issue` = issue number).
 */
export interface AddCommentResult extends Partial<OpBrief> {
	/** Comment id (legacy field). */
	id: number;
	/** Target issue number (legacy field). */
	issue: number;
	hygiene?: string[];
}

export async function addComment(
	cli: OneDevClient,
	params: { ref: string; content: string; defaultProject?: string }
): Promise<AddCommentResult> {
	try {
		const me = await cli.me();
		const wire = await resolveIssue(cli, params.ref, params.defaultProject);
		const h = analyzeAndFix(params.content);
		const created = await cli.post("/issue-comments", {
			issueId: wire.id,
			userId: me.id,
			content: h.fixed,
		});
		const brief = await issueOpBrief(cli, wire);
		return {
			id: Number(created),
			issue: wire.number,
			hygiene: combineHygiene(h.notices),
			ref: brief.ref,
			number: brief.number,
			state: brief.state,
			title: brief.title,
			urlHint: brief.urlHint,
			webUrl: brief.webUrl,
			oneLiner: brief.oneLiner,
		};
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}

export interface BatchCommentInput {
	ref: string;
	content: string;
}
export interface BatchCommentResult extends Partial<OpBrief> {
	ok: boolean;
	ref: string;
	id?: number;
	issue?: number;
	hygiene?: string[];
	error?: string;
}
export async function addCommentsBatch(
	cli: OneDevClient,
	inputs: BatchCommentInput[],
	defaultProject?: string
): Promise<{ total: number; succeeded: number; failed: number; results: BatchCommentResult[] }> {
	const results: BatchCommentResult[] = [];
	for (const it of inputs) {
		try {
			const r = await addComment(cli, { ref: it.ref, content: it.content, defaultProject });
			results.push({
				ok: true,
				ref: it.ref,
				id: r.id,
				issue: r.issue,
				hygiene: r.hygiene,
				// #5 batch/single 同构：成功元素携带与单操作相同的 brief 字段。
				number: r.number,
				state: r.state,
				title: r.title,
				urlHint: r.urlHint,
				webUrl: r.webUrl,
				oneLiner: r.oneLiner,
			});
		} catch (err) {
			results.push({ ok: false, ref: it.ref, error: batchItemError(err) });
		}
	}
	return {
		total: inputs.length,
		succeeded: results.filter((r) => r.ok).length,
		failed: results.filter((r) => !r.ok).length,
		results,
	};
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
