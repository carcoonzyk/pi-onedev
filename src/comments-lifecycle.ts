/**
 * 评论**生命周期策略层**：就地编辑（pi-onedev#98）。
 *
 * ---------------------------------------------------------------------------
 * 为什么这一层必须存在（#88 实测已经把服务端的底牌全部翻开）
 * ---------------------------------------------------------------------------
 * 服务端对一个「不可篡改账本」所需要的三样东西**全都不给**：
 *   - 编辑通道存在，但走 `POST /issue-comments/{id}`（PATCH/PUT 实测 405），body 是
 *     **裸 content 字符串**，且**零审计**：`GET /issues/{id}/changes` 里 0 痕迹，
 *     旧文只落内部 `IssueCommentRevision` 表，`/revisions`、`/history` 实测 404（无读口）。
 *   - 删除是 `dao.remove` **硬删**：行消失、`GET` 回 404，changes 只留一条**不含原文**的
 *     `IssueCommentRemoveData`。原文不可回收。
 *   - minimize / hide **0 处**（属「不可能」，非「未研究」）。
 *
 * ⇒「账本不可篡改」只能在这里（插件策略层）保证，于是本模块的铁律：
 *   **edit** = 就地改 + **同事务追加一条 append-only 更正评论**（写不进去就回滚旧文）。
 *
 * 为什么单独成文件：编辑动作的策略门（校验 / 留痕 / 回滚）体量与
 * `comments.ts`（add / list）同级，塞回去会把那个文件推过 500 行硬线（#45 尺寸门禁）。
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { translateError } from "./errors.js";
import { resolveIssue } from "./issues.js";
import { analyzeAndFix, combineHygiene } from "./text-hygiene.js";

// ---------------------------------------------------------------------------
// 共用：评论记录投影 + 校验工具
// ---------------------------------------------------------------------------

/** 评论记录的只读投影（`GET /issue-comments/{id}`；编辑/删除的判定都靠它）。 */
interface CommentRecord {
	id: number;
	userId?: number;
	date?: string;
	content: string;
	issueId?: number;
	revisionCount?: number;
}

function validationError(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/** 摘要：折叠空白后按长度截断（服务端旧文无 REST 读口，摘要是唯一留档）。 */
function summary(text: string, max: number): string {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** commentId 必须是正整数（brief.id），否则结构化报错且**零 HTTP**。 */
function requireCommentId(value: unknown): number {
	const n = typeof value === "string" ? Number(value) : value;
	if (typeof n !== "number" || !Number.isInteger(n) || n < 1)
		throw validationError(
			`commentId 必须是 >=1 的整数（实际 ${JSON.stringify(value)}）`,
			"commentId 是评论 id（action=list 返回的 brief.id），不是工单号"
		);
	return n;
}

/** 读单条评论；404 转成点名 commentId 的 NOT_FOUND（不产生任何写入）。 */
async function readComment(cli: OneDevClient, commentId: number): Promise<CommentRecord> {
	try {
		const rec = await cli.get<CommentRecord>(`/issue-comments/${commentId}`);
		if (!rec || typeof rec.content !== "string")
			throw new OneDevError(`评论 #${commentId} 的响应不含 content`, undefined, true);
		return rec;
	} catch (err) {
		if (err instanceof OneDevError && err.status === 404)
			throw new OneDevError(
				`评论 #${commentId} 不存在(404)：编辑/删除都以评论 id 为单位，不存在的 id 不产生任何写入`,
				404,
				true,
				{ code: "NOT_FOUND", hint: "用 action=list 拿真实评论 id（brief.id 即 commentId）" }
			);
		throw err;
	}
}

/**
 * 可写性判定（**所有校验都在第一次写 HTTP 之前**，绝不留「写一半才发现违规」）：
 * 1. 评论必须属于目标工单（防跨工单误改）；
 * 2. 只允许动自己写的评论 —— 服务端 `canModifyOrDelete` 的语义是「管理员或作者」，
 *    但账本纪律下改他的人文不能成为顺路能力（#83 事故链的形状就是「工具不顺手 → 想旁路」）。
 */
function assertWritable(rec: CommentRecord, commentId: number, issueId: number, me: number): void {
	if (rec.issueId !== undefined && rec.issueId !== issueId)
		throw validationError(
			`评论 #${commentId} 属于工单 ${rec.issueId}，不属于 ${issueId}`,
			"评论 id 与工单 id 都必须对上，避免在错的账本上做写操作"
		);
	if (rec.userId !== undefined && rec.userId !== me)
		throw new OneDevError(
			`拒绝修改评论 #${commentId}：作者是 userId=${rec.userId}，当前账号是 userId=${me}`,
			undefined,
			true,
			{
				code: "AUTH",
				hint: "wayfinder 账本不可篡改是策略层约束：本工具只动自己写的评论；他人的错误决议请追加更正评论，而不是改写他的人文",
			}
		);
}

// ---------------------------------------------------------------------------
// pi-onedev#98: 就地编辑 + append-only 更正评论（P1）
// ---------------------------------------------------------------------------

/** 更正评论的固定块首（append-only 账本条目；也是 #99 的拒删默认特征之一）。 */
const CORRECTION_HEADING = "## 【更正】";
/** 更正评论里的摘要长度上限。 */
const SUMMARY_MAX = 200;

export interface EditCommentParams {
	ref: string;
	/** 评论 id（`action=list` 的 brief.id，不是工单号）。 */
	commentId: number;
	/** 新正文。**裸字符串**上线：JSON 包装会把引号写进正文。 */
	content: string;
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
	hygiene?: string[];
}

/**
 * 就地编辑一条评论，并**同事务追加一条更正评论**（#98 P1）。三个服务端坑在此收口：
 * 1. `POST /issue-comments/{id}` 的 body 是**裸 content 字符串**，且必须
 *    `application/json`（`text/plain` → 415）；若发 JSON 字符串字面量，**引号会被写进正文**。
 *    故走 `cli.post(path, string)` —— client 对 string body 原样上线，不做二次编码。
 * 2. 同文重发 200 但 `revisionCount` 不变（`IssueCommentResource` 幂等守卫）⇒ 先拒 no-op，
 *    否则会为一次「没改」的编辑追加一条假更正。
 * 3. 权限 `canModifyOrDelete` = `canManageIssues` 或作者本人 ⇒ 见 assertWritable。
 */
export async function editComment(
	cli: OneDevClient,
	p: EditCommentParams
): Promise<EditCommentResult> {
	const commentId = requireCommentId(p.commentId);
	const me = await cli.me();
	const wire = await resolveIssue(cli, p.ref, p.defaultProject);
	const before = await readComment(cli, commentId);
	assertWritable(before, commentId, wire.id, me.id);

	const h = analyzeAndFix(typeof p.content === "string" ? p.content : "");
	const next = h.fixed;
	if (next.trim().length === 0)
		throw validationError(
			`评论 #${commentId} 的新正文为空`,
			"空正文会抹掉账本内容；要删除请走 action=delete（默认关闭）"
		);
	if (next === before.content)
		throw validationError(
			`评论 #${commentId} 的新正文与旧文**完全相同**（no-op）`,
			"服务端同文重发 200 但 revisionCount 不变（#88 幂等守卫）；本模块拒绝为一次没改的编辑追加假更正"
		);

	// 1) 就地编辑：string body 原样上线 ⇒ 正文里**不会**多出一层引号。
	await cli.post(`/issue-comments/${commentId}`, next);

	// 2) 写后回读：服务端零审计，不回读等于没验证过账本。
	const after = await readComment(cli, commentId);
	if (after.content !== next)
		throw new OneDevError(
			`评论 #${commentId} 写入后回读不一致：期望 ${JSON.stringify(summary(next, SUMMARY_MAX))}，实际 ${JSON.stringify(summary(after.content, SUMMARY_MAX))}（本次未追加更正评论）`,
			undefined,
			true,
			{ hint: "不一致通常意味着传输层做了二次编码；服务端把 body 原样当正文" }
		);

	// 3) 更正评论：写不进去 ⇒ 立刻回滚旧文，绝不留「无痕篡改」。
	let correctionId: number;
	try {
		const created = await cli.post("/issue-comments", {
			issueId: wire.id,
			userId: me.id,
			content: correctionBody({ commentId, before, next, note: p.note?.trim() }),
		});
		correctionId = Number(created);
	} catch (err) {
		const rolledBack = await rollback(cli, commentId, before.content);
		throw new OneDevError(
			`就地编辑已生效但更正评论写入失败（${translateError(err)}）；回滚旧文${rolledBack ? "成功" : "**失败——账本已处于无痕篡改态，请立即手工追加说明**"}`,
			undefined,
			true,
			{ code: "UPSTREAM", hint: "编辑必须与更正评论成对落地；单边成功即破坏可追溯性" }
		);
	}

	return {
		id: commentId,
		issue: wire.number,
		revisionCount: after.revisionCount ?? 0,
		correctionId,
		previousContent: before.content,
		hygiene: combineHygiene(h.notices),
	};
}

/** 更正评论正文：**同时**含旧文摘要与新文摘要（#98 轴3 的判据落点）。 */
function correctionBody(p: {
	commentId: number;
	before: CommentRecord;
	next: string;
	note?: string;
}): string {
	return [
		`${CORRECTION_HEADING}评论 #${p.commentId} 就地编辑`,
		"",
		`- 时间: ${new Date().toISOString()}`,
		`- 原因: ${p.note && p.note.length > 0 ? p.note : "未提供"}`,
		`- 旧文摘要: ${summary(p.before.content, SUMMARY_MAX)}`,
		`- 新文摘要: ${summary(p.next, SUMMARY_MAX)}`,
		"",
		"> 服务端编辑**零审计**（changes 流 0 痕迹、旧文只落无 REST 读口的内部表）。本评论是此次编辑唯一的 append-only 痕迹，删掉它就等于抹掉账本。",
	].join("\n");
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
