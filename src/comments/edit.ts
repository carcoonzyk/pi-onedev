/**
 * 评论**锚点编辑适配器**（`edits`；pi-onedev#193 / 决议 #188 comment 12280）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要一层适配器（服务端的写单元决定了顺序）
 * ---------------------------------------------------------------------------
 * OneDev 的评论编辑是 `POST /issue-comments/{id}`，body 是**一整篇新正文** ⇒ N 条锚点
 * 只在内存里合成一个字符串，批内部分应用在结构上不可能。真正会「部分应用」的只有一处：
 * **edit POST + 更正评论 POST 这一对**（本模块唯一的跨请求两阶段写）。
 *
 * 于是本模块的纪律是「**能失败的事全部前置**」（pi 的 `d448c51e2` 事故：先写盘、后算 diff，
 * 大文件把「已写入 + 工具报错」这个最坏状态直接送给模型）。顺序：
 *
 *   1. 零 HTTP 的前置：互斥 / 形状 / 整篇卫生与长度；
 *   2. 初读 `content` + `revisionCount`（基线）；
 *   3. plan → 每条 newText 的卫生 → sha256 → deltas → **更正评论正文**（全部算完）；
 *   4. **POST 前重读守卫**：`content` 或 `revisionCount` 变了 ⇒ 拒绝、零写入；
 *   5. 唯一一次 edit POST；
 *   6. 回读校验：内容相等 **且** `revisionCount === 基线 + 1`（效果证明）；
 *   7. 更正评论 POST（失败 ⇒ 回滚旧文并回读确认 ⇒ 三态 `applied`）。
 *
 * `revisionCount` 是服务端给的**效果证明**（一手：`IssueCommentResource.updateComment`
 * 内容相同则什么都不做，不同才 `+1`），同时也是唯一的乐观锁 token（无 If-Match）。
 *
 * 失败三态挂在错误信封的 `details.applied` 上（`no` / `compensated` / `uncompensated` /
 * `unknown`）—— 模型是否重放取决于它能否**机器可读**地判断账本变了没有，文案会被复述走样。
 */

import { createHash } from "node:crypto";

import {
	type AnchorEditDelta,
	type AnchorEditSite,
	normalizeAnchorEdits,
	planAnchorEdits,
} from "../anchor-edits.js";
import { type OneDevClient, OneDevError } from "../client.js";
import { translateInPlace } from "../errors.js";
import { resolveIssue } from "../issues.js";
import { analyzeAndFix, combineHygiene } from "../text-hygiene.js";
import {
	type CommentRecord,
	MAX_COMMENT_CONTENT_LEN,
	SUMMARY_MAX,
	assertWritable,
	readComment,
	requireCommentId,
	summary,
	validationError,
} from "./shared.js";

/** 更正评论的固定块首（append-only 账本条目；也是 delete 的拒删默认特征之一）。 */
const CORRECTION_HEADING = "## 【更正】";

export interface EditCommentParams {
	ref: string;
	/** 评论 id（`action=list` 的 brief.id，不是工单号）。 */
	commentId: number;
	/** 整篇新正文（与 `edits` **互斥**）。裸字符串上线：JSON 包装会把引号写进正文。 */
	content?: string;
	/** 锚点编辑批（与 `content` 互斥）；数组 / 单个对象 / JSON 字符串形态都接受。 */
	edits?: unknown;
	/** 为什么改（写进更正评论；缺省记作「未提供」）。 */
	note?: string;
	defaultProject?: string;
}

export interface EditCommentResult {
	/** 被编辑的评论 id。 */
	id: number;
	/** 所属工单号（per-project number）。 */
	issue: number;
	/** 编辑后的 `revisionCount`（同文重发服务端不计数 ⇒ 本模块先拒 no-op）。 */
	revisionCount: number;
	/** 同事务追加的更正评论 id —— 此次编辑**唯一**的 append-only 痕迹锚点。 */
	correctionId: number;
	/** 旧文（服务端不回显，这里按读取时的值原样回传，供调用方自证）。 */
	previousContent: string;
	/** 成功标记（失败时对应字段在错误信封 `details.applied`）。 */
	applied: "yes";
	/** 新文 sha256（更正评论里同时落一份，账本可自证「改成了什么」）。 */
	sha256: string;
	/** 锚点路径逐条 diff 摘要（整篇 `content` 路径不带）。 */
	deltas?: AnchorEditDelta[];
	hygiene?: string[];
}

/** 写入是否落地过的三态 + 未知态（调用方据此决定能不能重放）。 */
type AppliedState = "no" | "compensated" | "uncompensated" | "unknown";

function applied(details: AppliedState): Record<string, unknown> {
	return { applied: details };
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * 锚点判据的失败**全部前置**（批内校验 / 形状）：给它们统一钉上 `applied: "no"`。
 * 这样调用方只需看一个字段就能决定能不能重放同一批锚点，不用去认错误来自哪一层。
 */
function markNoWrite<T>(fn: () => T): T {
	try {
		return fn();
	} catch (err) {
		if (err instanceof OneDevError) err.details = applied("no");
		throw err;
	}
}

/** 100,000 字符预检：服务端 `setContent` 是**静默 abbreviate**，不能等回读才发现。 */
function assertContentLength(content: string, commentId: number): void {
	if (content.length <= MAX_COMMENT_CONTENT_LEN) return;
	throw validationError(
		`评论 #${commentId} 的最终正文 ${content.length} 字符，超过服务端上限 ${MAX_COMMENT_CONTENT_LEN}（EntityComment.MAX_CONTENT_LEN）：服务端会**静默截断**，拒绝写入`,
		"拆成多条评论，或先删减正文；截断是静默的（200 且无任何报错），本模块不等回读才发现",
		applied("no")
	);
}

/**
 * 就地编辑一条评论，并**同事务追加一条更正评论**（#98 P1 + #193 锚点编辑）。
 *
 * 三个服务端坑在此收口：
 * 1. `POST /issue-comments/{id}` 的 body 是**裸 content 字符串**，且必须
 *    `application/json`（`text/plain` → 415）；若发 JSON 字符串字面量，**引号会被写进正文**。
 *    故走 `cli.post(path, string)` —— client 对 string body 原样上线，不做二次编码。
 * 2. 同文重发 200 但 `revisionCount` 不变（服务端幂等守卫）⇒ 先拒 no-op，
 *    否则会为一次「没改」的编辑追加一条假更正。
 * 3. 权限 `canModifyOrDelete` = `canManageIssues` 或作者本人 ⇒ 见 shared.ts 的 assertWritable。
 */
export async function editComment(
	cli: OneDevClient,
	p: EditCommentParams
): Promise<EditCommentResult> {
	const commentId = requireCommentId(p.commentId);
	const hasContent = p.content !== undefined;
	const hasEdits = p.edits !== undefined;
	if (hasContent && hasEdits)
		throw validationError(
			"content 与 edits 互斥：整篇覆盖 与 锚点外科编辑 不能在同一次 edit 中同时提供（未发出任何写请求）",
			"二选一：整篇请只传 content；锚点编辑请只传 edits",
			applied("no")
		);
	if (!hasContent && !hasEdits)
		throw validationError(
			"content 与 edits 至少给一个：没有正文来源的 edit 是「什么都不会发生」的请求（未发出任何写请求）",
			'整篇覆盖用 content；局部改锚点用 edits: [{"oldText":"…","newText":"…"}]',
			applied("no")
		);

	// ---- 零 HTTP 前置（整篇路径的卫生/空正文/长度；锚点路径的解析与形状）----------
	const site: AnchorEditSite = {
		label: `comment#${commentId}`,
		param: "edits",
		rewrite: "content",
		inspectHint: "只想确认片段存在请用 onedev_comment action=get",
	};
	let hygieneNotices: string[] = [];
	let wholeContent: string | undefined;
	if (hasContent) {
		const h = analyzeAndFix(typeof p.content === "string" ? p.content : "");
		hygieneNotices = h.notices;
		wholeContent = h.fixed;
		if (wholeContent.trim().length === 0)
			throw validationError(
				`评论 #${commentId} 的新正文为空`,
				"空正文会抹掉账本内容；要删除请走 action=delete（默认关闭）",
				applied("no")
			);
		assertContentLength(wholeContent, commentId);
	}
	const requestedEdits = hasEdits
		? markNoWrite(() => normalizeAnchorEdits(p.edits, site))
		: undefined;

	// ---- HTTP 前置校验（读评论 / 归属 / 作者）------------------------------------
	const me = await cli.me();
	const wire = await resolveIssue(cli, p.ref, p.defaultProject);
	const before = await readComment(cli, commentId);
	assertWritable(before, commentId, wire.id, me.id);
	const baselineContent = before.content;
	const baselineRevision = before.revisionCount ?? 0;

	// ---- 全部可失败的计算前置（plan / 卫生 / sha256 / deltas / 更正评论正文）------
	let next: string;
	let deltas: AnchorEditDelta[] | undefined;
	if (requestedEdits !== undefined) {
		// 卫生**只作用于每条 newText**：原文其余部分逐字不动（外科手术只切那一刀）。
		const prepared = requestedEdits.map((edit) => {
			const h = analyzeAndFix(edit.newText);
			hygieneNotices = [...hygieneNotices, ...h.notices];
			return { oldText: edit.oldText, newText: h.fixed };
		});
		const plan = markNoWrite(() => planAnchorEdits(baselineContent, prepared, site));
		next = plan.content;
		deltas = plan.deltas;
	} else {
		next = wholeContent ?? "";
	}
	if (deltas === undefined && next.trim().length === 0)
		throw validationError(
			`评论 #${commentId} 的新正文为空`,
			"空正文会抹掉账本内容；要删除请走 action=delete（默认关闭）",
			applied("no")
		);
	if (next === baselineContent)
		throw validationError(
			`评论 #${commentId} 的新正文与旧文**完全相同**（no-op）`,
			"服务端同文重发 200 但 revisionCount 不变（#88 幂等守卫）；本模块拒绝为一次没改的编辑追加假更正",
			applied("no")
		);
	assertContentLength(next, commentId);
	const digest = sha256(next);
	const correction = correctionBody({
		commentId,
		before,
		next,
		note: p.note?.trim(),
		deltas,
		sha256: digest,
	});

	// ---- POST 前重读守卫（服务端无 If-Match ⇒ 把静默覆盖换成响亮失败）-------------
	const guard = await readComment(cli, commentId);
	if (guard.content !== baselineContent || (guard.revisionCount ?? 0) !== baselineRevision)
		throw validationError(
			`评论 #${commentId} 在读取后、写入前已被改动（content 或 revisionCount 与初读不一致）：拒绝静默覆盖本次读取到的基线（未发出任何写请求）`,
			"重新 action=list 读回最新正文再改；concurrent edit 的 revisionCount 是唯一可用的乐观锁",
			applied("no")
		);

	// ---- 唯一一次 edit POST ------------------------------------------------------
	await cli.post(`/issue-comments/${commentId}`, next);

	// ---- 效果证明（内容相等 + revisionCount 恰好 +1）-----------------------------
	const after = await readComment(cli, commentId);
	const afterRevision = after.revisionCount ?? 0;
	if (after.content !== next || afterRevision !== baselineRevision + 1)
		throw new OneDevError(
			`评论 #${commentId} 写入后回读与期望不一致：期望 revisionCount ${baselineRevision + 1} 且正文逐字相等，实际 revisionCount ${afterRevision}、正文 ${
				after.content === next
					? "相等"
					: `不同（${JSON.stringify(summary(after.content, SUMMARY_MAX))}）`
			}（本次未追加更正评论）`,
			undefined,
			true,
			{
				// 乐观锁失手的语义面：写已发出，状态未确认 —— 调用方必须**重读**而不是重放。
				// （业务错误在本进程内成形，不跨 UDS；wire 四键只搬**病因**码。）
				code: "CONFLICT",
				hint: "状态未确认：**禁止重放**，先用 action=list 读回账本，再决定是否补一条更正评论",
				details: applied("unknown"),
			}
		);

	// ---- 更正评论（失败 ⇒ 回滚旧文并回读确认）-----------------------------------
	let correctionId: number;
	try {
		const created = await cli.post("/issue-comments", {
			issueId: wire.id,
			userId: me.id,
			content: correction,
		});
		correctionId = Number(created);
	} catch (err) {
		const rolledBack = await rollback(cli, commentId, before.content);
		// 三态标注**原地**写在同一个错误对象上（重建对象会把 cause/code 写丢）。
		if (err instanceof OneDevError)
			err.details = applied(rolledBack ? "compensated" : "uncompensated");
		throw translateInPlace(err, {
			hint: rolledBack
				? "编辑必须与更正评论成对落地；单边成功即破坏可追溯性"
				: "账本已处于无痕篡改态：**禁止重放**，先手工重读该评论并追加说明",
			message: (msg) =>
				`就地编辑已生效但更正评论写入失败（${msg}）；回滚旧文${
					rolledBack ? "成功" : "失败——账本已处于无痕篡改态，**禁止重放**，请立即手工追加说明"
				}`,
		});
	}

	return {
		id: commentId,
		issue: wire.number,
		revisionCount: afterRevision,
		correctionId,
		previousContent: before.content,
		applied: "yes",
		sha256: digest,
		...(deltas === undefined ? {} : { deltas }),
		hygiene: combineHygiene(hygieneNotices),
	};
}

/**
 * 更正评论正文：`## 【更正】` 结构不变，新增 `### 变更`（逐条 delta）+ 新文 sha256。
 * 账本要回答的是「改了什么、改在哪、改完长什么样」，这三样都在这里。
 */
function correctionBody(p: {
	commentId: number;
	before: CommentRecord;
	next: string;
	note?: string;
	deltas?: AnchorEditDelta[];
	sha256: string;
}): string {
	const lines = [
		`${CORRECTION_HEADING}评论 #${p.commentId} 就地编辑`,
		"",
		`- 时间: ${new Date().toISOString()}`,
		`- 原因: ${p.note && p.note.length > 0 ? p.note : "未提供"}`,
		`- 旧文摘要: ${summary(p.before.content, SUMMARY_MAX)}`,
		`- 新文摘要: ${summary(p.next, SUMMARY_MAX)}`,
		`- 新文 sha256: ${p.sha256}`,
	];
	if (p.deltas !== undefined && p.deltas.length > 0) {
		lines.push("", "### 变更");
		for (const d of p.deltas) {
			lines.push(
				`${d.index + 1}. 第 ${d.startLine}–${d.endLine} 行：${d.oldLength}→${d.newLength} 字符（Δ${d.deltaLength >= 0 ? "+" : ""}${d.deltaLength}），锚点 «${d.anchor}»，matchedBy: ${d.matchedBy}`
			);
		}
	}
	lines.push(
		"",
		"> 服务端编辑**零审计**（changes 流 0 痕迹、旧文只落无 REST 读口的内部表）。本评论是此次编辑唯一的 append-only 痕迹，删掉它就等于抹掉账本。"
	);
	return lines.join("\n");
}

/** 回滚旧文（尽力而为）；返回值 = 是否**回读确认**已复原。 */
async function rollback(
	cli: OneDevClient,
	commentId: number,
	oldContent: string
): Promise<boolean> {
	try {
		await cli.post(`/issue-comments/${commentId}`, oldContent);
		return (await readComment(cli, commentId)).content === oldContent;
	} catch {
		return false;
	}
}
