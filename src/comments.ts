/**
 * onedev_comments ops: add / list.
 * POST /issue-comments {issueId,userId,content} -> new comment id
 * GET  /issues/{id}/comments
 * (userId is required in practice by OneDev 16.x — we use the account's own id.)
 *
 * 编辑 / 删除（以及它们的策略门：更正评论、删除默认关闭、墓碑）在 ./comments-lifecycle.ts。
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { batchItemError, rethrowTranslated } from "./errors.js";
import { type CommentBrief, briefComment } from "./format.js";
import { issueOpBrief, resolveIssue } from "./issues.js";
import { type ListCompleteness, listCompleteness } from "./list-envelope.js";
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
		rethrowTranslated(err);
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
	params: ListCommentsParams
): Promise<ListCommentsResult> {
	const order = resolveCommentOrder(params.order);
	const limit = resolveCommentWindowLimit(params.limit);
	const offset = resolveCommentWindowOffset(params.offset);
	const wire = await resolveIssue(cli, params.ref, params.defaultProject);
	const comments = await cli.get<IssueCommentRaw[]>(`/issues/${wire.id}/comments`);
	const all = Array.isArray(comments) ? comments : [];
	const totalCount = all.length;
	// 服务端返回的是**全量数组**（无 offset/count 分页，见模块头），窗口化只能在客户端做。
	// 省的是**上下文**，带宽一分不省。
	// 顺序也必须由客户端建立（#191 / 决议 #186）：`Issue.comments` 没有 `@OrderBy`，
	// 服务端数组是**物理/未定义顺序**，且编辑走 `dao.persist` 会被 MVCC 重写行 ⇒ 位置漂移。
	// 先在客户端排成全序 `(date, id)` 升序，再切 offset/limit；`desc` 只是这条全序**精确逆序**。
	const ordered = orderComments(all, order);
	const start = Math.min(offset, totalCount);
	const window = ordered.slice(start, start + limit);
	const returned = window.length;
	// `#112`：完整性判据的**单一真相**在 list-envelope.ts。评论是"服务端回全量数组 + 客户端窗口化"
	// ⇒ 总数**廉价可知** ⇒ 走精确判据（truncated ⇔ 窗口未覆盖全部），且 totalCount 是真的总数。
	const completeness = listCompleteness({ start, returned, totalCount });
	return {
		order,
		sort: "created",
		offset,
		limit,
		totalCount,
		...completeness,
		comments: window.map((c) => briefComment(c)),
		...(completeness.truncated
			? { hint: commentWindowHint({ offset, totalCount, returned }) }
			: {}),
	};
}

/** 评论窗口契约（pi-onedev#83；服务端无分页，只能在客户端做）。 */
export interface ListCommentsParams {
	ref: string;
	/** 窗口大小（returns 上限）。默认 50；> {@link MAX_COMMENT_WINDOW} ⇒ 响亮报错，**不静默钳制**。 */
	limit?: number;
	/** 0-based offset，作用在 `order` 排序**之后**。默认 0。 */
	offset?: number;
	/** `"asc"`（默认，最早在前）| `"desc"`（最新在前）。 */
	order?: "asc" | "desc";
	defaultProject?: string;
}

/** 窗口化后的响应：自带“一共有几条 / 还有没有更多”。 */
export interface ListCommentsResult extends ListCompleteness {
	order: "asc" | "desc";
	/** 排序键的**唯一合法值**：`(date, id)` 升序（`desc` 是它的逆序）。不是服务端顺序（#191）。 */
	sort: "created";
	/** 调用方请求的 offset（即使超出 totalCount 也原样回显）。 */
	offset: number;
	limit: number;
	/** 服务端返回的评论总数（全量数组长度）。 */
	totalCount: number;
	comments: CommentBrief[];
	/** `truncated` 时给的人类可读续读指路。 */
	hint?: string;
}

/** 客户端窗口上限：超过即报错（自定上限存在的意义是防止把整张工单倒进上下文）。 */
export const MAX_COMMENT_WINDOW = 200;
const DEFAULT_COMMENT_WINDOW = 50;

function validationError(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

function resolveCommentOrder(order: "asc" | "desc" | undefined): "asc" | "desc" {
	if (order === undefined) return "asc";
	if (order === "asc" || order === "desc") return order;
	throw validationError(
		`order 只接受 "asc" | "desc"（实际 ${JSON.stringify(order)}）`,
		'"asc"=最早在前（默认，向后兼容）；"desc"=最新在前（直接读长命工单的尾部裁决）'
	);
}

function resolveCommentWindowLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_COMMENT_WINDOW;
	if (!Number.isInteger(limit) || limit < 1) {
		throw validationError(
			`limit 必须是 >=1 的整数（实际 ${JSON.stringify(limit)}）`,
			"limit 是窗口大小；不传则默认 50"
		);
	}
	if (limit > MAX_COMMENT_WINDOW) {
		throw validationError(
			`limit ${limit} 超过客户端窗口上限 ${MAX_COMMENT_WINDOW}（拒绝静默钳制）`,
			`要读更多请用 offset 分段读（每次 <= ${MAX_COMMENT_WINDOW}），或用 order:"desc" 直接读最新`
		);
	}
	return limit;
}

function resolveCommentWindowOffset(offset: number | undefined): number {
	if (offset === undefined) return 0;
	if (!Number.isInteger(offset) || offset < 0) {
		throw validationError(
			`offset 必须是 >=0 的整数（实际 ${JSON.stringify(offset)}）`,
			"offset 是 0-based 窗口起点，作用在 order 排序之后"
		);
	}
	return offset;
}

function commentWindowHint(input: {
	offset: number;
	totalCount: number;
	returned: number;
}): string {
	const before = Math.min(input.offset, input.totalCount);
	const after = input.totalCount - before - input.returned;
	const parts: string[] = [];
	if (before > 0) parts.push(`更靠前 ${before} 条`);
	if (after > 0) parts.push(`更靠后 ${after} 条`);
	return `本次窗口 ${input.returned}/${input.totalCount} 条，窗口外还有 ${parts.join("、") || "0 条"}（truncated=true）；续读用 offset=${input.offset + input.returned}，或 order:"desc" 直接读最新`;
}

interface IssueCommentRaw {
	id: number;
	userId?: number;
	content: string;
	date?: string;
	revisionCount?: number;
}

/**
 * 评论的全序键：`(date, id)`。`date` 缺失/非法 ⇒ `-Infinity`（排最前，异常态要可见），
 * `id` 唯一 ⇒ 兜底成全序。`-Infinity` 只是比较器哨兵，不会序列化（pi-onedev#191 / #186 Q1）。
 */
function commentSortTime(c: IssueCommentRaw): number {
	// 缺失/null ⇒ `Date.parse("")` = NaN，与非法串同路（都在边界处一次性解码，不在调用点分支）。
	const t = Date.parse(c.date ?? "");
	return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/** `(date, id)` 升序比较器：全序判据只此一处，`orderComments` 是唯一调用者。 */
function compareComments(a: IssueCommentRaw, b: IssueCommentRaw): number {
	const ta = commentSortTime(a);
	const tb = commentSortTime(b);
	if (ta < tb) return -1;
	if (ta > tb) return 1;
	return a.id - b.id;
}

/**
 * 按 `(date, id)` 升序排全序；`desc` = **精确逆序**（`[...asc].reverse()`），
 * 不是第二套比较器 —— 同日 / null date 的边界只有一处真相（#186 Q2）。
 */
function orderComments(all: IssueCommentRaw[], order: "asc" | "desc"): IssueCommentRaw[] {
	const asc = [...all].sort(compareComments);
	return order === "desc" ? asc.toReversed() : asc;
}
