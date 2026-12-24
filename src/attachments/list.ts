/**
 * 工单附件**回取清单**（pi-onedev#192；决议 #187 Q2=B）。
 *
 * 服务端**没有**列举附件的 REST 端点，markdown 引用是唯一可读来源。所以响应必须显式声明
 * 覆盖范围（coverage/maybeUnlisted），不假装能列出未被引用的附件，也不按 uuid 猜名字。
 *
 * 扫描面 = 工单正文 + 全部评论（评论按 asc 分窗读到底：窗口上限是上下文预算，不是语义）。
 * 每个 `/~downloads/...` 候选要么成为附件（按路径去重、合并 referencedBy），要么进
 * `invalidRefs`（带 reason）——**绝不静默丢弃**：坏引用正是最有价值的排障线索。
 */
import type { OneDevClient } from "../client.js";
import { MAX_COMMENT_WINDOW, listComments } from "../comments.js";
import { issueOpBrief, resolveIssue } from "../issues.js";
import { isDownloadPath, parseDownloadPath } from "../runtime/download-path.js";
import type {
	InvalidAttachmentRef,
	ListAttachmentsParams,
	ListAttachmentsResult,
	ListedAttachment,
} from "./types.js";

/**
 * 候选 URL 的出现形态：markdown 链接/图片/裸文本都算；遇空白与常见包裹符即止。
 *
 * 🔴 为什么不直接排除 `)`：`encodeURIComponent` 不编码圆括号，真实附件名就是
 * `报告 (1).png`（#64 的一手实测）。排除 `)` 会把名字截成 `报告 (1`，于是"合法引用"被
 * 误判成 invalidRefs —— 静默的错误比明确的错误更毒。
 */
const CANDIDATE_RE = /\/~downloads\/[^\s<>"'`\[\]]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

/** 去掉包裹用的圆括号：只在**未配平**时裁（名字里的 `(1)` 是配平的，必须留下）。 */
function trimCandidate(raw: string): string {
	let out = raw.replace(TRAILING_PUNCT_RE, "");
	while (out.endsWith(")")) {
		const open = (out.match(/\(/g) ?? []).length;
		const close = (out.match(/\)/g) ?? []).length;
		if (close <= open) break;
		out = out.slice(0, -1).replace(TRAILING_PUNCT_RE, "");
	}
	return out;
}
/** invalidRefs 里保留的原文长度上限（坏引用可能很长，日志/上下文都得有界）。 */
const MAX_INVALID_REF_CHARS = 200;
/** 分窗读评论的硬上界（防御：服务端 totalCount 撒谎时不进无界循环）。 */
const MAX_COMMENT_SCAN = 20_000;

interface IssueDetailRow {
	id?: number;
	number?: number;
	projectId?: number;
	description?: string | null;
	uuid?: string | null;
}

interface CommentRow {
	id: number;
	content?: string;
}

function reasonOf(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	return message.replace(/^blocked unsafe download path:\s*/, "");
}

/** 扫描一段 markdown：合法引用按路径去重，坏引用带 reason 记录。 */
function scan(
	text: string,
	source: string,
	attachments: Map<string, ListedAttachment>,
	invalidRefs: InvalidAttachmentRef[],
	server: string
): void {
	for (const match of text.matchAll(CANDIDATE_RE)) {
		const raw = trimCandidate(match[0]);
		if (raw.length === 0) continue;
		if (!isDownloadPath(raw)) {
			let reason = "不是合法的 /~downloads/ 附件路径";
			try {
				parseDownloadPath(raw);
			} catch (err) {
				reason = reasonOf(err);
			}
			invalidRefs.push({ ref: raw.slice(0, MAX_INVALID_REF_CHARS), reason, source });
			continue;
		}
		const parsed = parseDownloadPath(raw);
		const existing = attachments.get(parsed.path);
		if (existing === undefined) {
			attachments.set(parsed.path, {
				name: parsed.fileName,
				url: parsed.path,
				absoluteUrl: `${server}${parsed.path}`,
				referencedBy: [source],
			});
		} else if (!existing.referencedBy.includes(source)) {
			existing.referencedBy.push(source);
		}
	}
}

/** 评论读到底（窗口化是上下文预算；完整性判据仍是 listCompleteness 那一份）。 */
async function allComments(
	cli: OneDevClient,
	params: ListAttachmentsParams
): Promise<CommentRow[]> {
	const out: CommentRow[] = [];
	for (let offset = 0; offset < MAX_COMMENT_SCAN; ) {
		const page = await listComments(cli, {
			ref: params.ref,
			...(params.defaultProject === undefined ? {} : { defaultProject: params.defaultProject }),
			limit: MAX_COMMENT_WINDOW,
			offset,
		});
		out.push(...(page.comments as CommentRow[]));
		if (page.comments.length === 0) break;
		offset += page.comments.length;
		if (offset >= page.totalCount) break;
	}
	return out;
}

export async function listIssueAttachments(
	cli: OneDevClient,
	params: ListAttachmentsParams
): Promise<ListAttachmentsResult> {
	const wire = await resolveIssue(cli, params.ref, params.defaultProject);
	// 单条读出 uuid（附件组）与正文：列表响应不保证带 uuid，而它是构造/核对 URL 的必需事实。
	const detail = await cli.get<IssueDetailRow>(`/issues/${wire.id}`);
	const brief = await issueOpBrief(cli, wire, { projectPath: params.defaultProject });
	const comments = await allComments(cli, params);
	const description = typeof detail.description === "string" ? detail.description : "";
	const attachments = new Map<string, ListedAttachment>();
	const invalidRefs: InvalidAttachmentRef[] = [];
	scan(description, "description", attachments, invalidRefs, cli.server);
	for (const comment of comments)
		scan(
			String(comment.content ?? ""),
			`comment:${comment.id}`,
			attachments,
			invalidRefs,
			cli.server
		);
	const projectId = detail.projectId ?? wire.projectId ?? null;
	const attachmentGroup =
		typeof detail.uuid === "string" && detail.uuid.length > 0 ? detail.uuid : null;
	const rows = [...attachments.values()];
	return {
		ref: brief.ref,
		number: wire.number,
		id: wire.id,
		projectId: projectId === undefined ? null : projectId,
		attachmentGroup,
		coverage: "markdown-referenced",
		maybeUnlisted: true,
		attachments: rows,
		invalidRefs,
		total: rows.length,
		scanned: { description: description.length > 0, comments: comments.length },
	};
}
