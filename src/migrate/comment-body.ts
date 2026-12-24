/**
 * 迁移评论的正文成形（pi-onedev#195 / 194b；契约 #189 §4）。
 *
 * 三件事，一件事一处：
 *   1. **首行出处**：`> 原作者 user#7 · 2026-11-02T00:00:00Z` —— 评论 `date` 是
 *      `@JsonProperty(READ_ONLY)` ⇒ 原时间只能文本化，放首行比埋文末更容易被看到；
 *   2. **幂等 marker**：`<!-- pi-onedev:migrated-comment-from:{sourceRef}:{commentId} -->`
 *      —— 续跑/重跑按它在目标单里找"这条源评论搬过了"，于是不会重复 POST；
 *   3. **不冒充用户名**：REST 只暴露 `/users/me`，没有用户目录读口 ⇒ 出处写
 *      `user#<id>`（不臆造 `@alice`）。管理员 token 下 `userId` 仍是原作者 id。
 */
const COMMENT_MARKER_PREFIX = "<!-- pi-onedev:migrated-comment-from:";
const COMMENT_MARKER_SUFFIX = " -->";

interface CommentMarker {
	/** 源工单引用（`src/proj#196`）。 */
	sourceRef: string;
	commentId: number;
	raw: string;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function commentMarker(sourceRef: string, commentId: number): string {
	const ref = sourceRef.trim();
	if (ref.length === 0 || /[\s]/.test(ref))
		throw new Error(`commentMarker: 非法 sourceRef ${JSON.stringify(sourceRef)}`);
	if (!Number.isSafeInteger(commentId) || commentId <= 0)
		throw new Error(`commentMarker: 非法 commentId ${JSON.stringify(commentId)}`);
	return `${COMMENT_MARKER_PREFIX}${ref}:${String(commentId)}${COMMENT_MARKER_SUFFIX}`;
}

const MARKER_RE = new RegExp(
	`${escapeRegExp(COMMENT_MARKER_PREFIX)}([^\\s:]+):(\\d+)${escapeRegExp(COMMENT_MARKER_SUFFIX)}`,
	"g"
);

/** 全部 marker（畸形不匹配 ⇒ 空集，绝不猜）。 */
function findCommentMarkers(text: string): CommentMarker[] {
	const out: CommentMarker[] = [];
	for (const match of text.matchAll(MARKER_RE)) {
		out.push({
			sourceRef: match[1] as string,
			commentId: Number(match[2]),
			raw: match[0],
		});
	}
	return out;
}

/** 目标单里已迁移过的评论 id（续跑跳过判据）。 */
export function migratedCommentIds(texts: readonly string[]): Set<number> {
	const ids = new Set<number>();
	for (const text of texts) for (const m of findCommentMarkers(text)) ids.add(m.commentId);
	return ids;
}

export interface MigratedCommentInput {
	/** 已做过引用/附件 URL 改写的正文。 */
	content: string;
	authorUserId: number | null;
	/** 源评论时间（原样；null ⇒ 文本标注"不可读"）。 */
	date: string | null;
	marker: string;
}

/** 迁移后的评论正文：首行出处 + 原文 + 幂等 marker。 */
export function migratedCommentBody(input: MigratedCommentInput): string {
	const author = input.authorUserId === null ? "未知" : `user#${String(input.authorUserId)}`;
	const date = input.date ?? "时间不可读";
	return [`> 原作者 ${author} · ${date}`, "", input.content, "", input.marker].join("\n");
}
