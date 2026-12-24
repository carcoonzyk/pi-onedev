/**
 * 评论记录的**共用投影与写前校验**（pi-onedev#193 从 410 行的 `comments-lifecycle.ts` 抽出）。
 *
 * 为什么单独一层：edit（`./comments/edit.ts`）与 delete（`../comments-lifecycle.ts`）共用同一份
 * "读一条评论 + 判断能不能动它"的判据。把它留在 lifecycle 里，评论适配器就得反向依赖生命周期
 * 层（模块方向反转）；复制一份则是两套判据（必然漂移）。故投影与校验只有这一个家。
 *
 * 所有校验都在**第一次写 HTTP 之前**完成：绝不留「写一半才发现违规」。
 */

import { type OneDevClient, OneDevError } from "../client.js";

/** 评论记录的只读投影（`GET /issue-comments/{id}`；编辑/删除的判定都靠它）。 */
export interface CommentRecord {
	id: number;
	userId?: number;
	date?: string;
	content: string;
	issueId?: number;
	revisionCount?: number;
}

/** 更正评论里的摘要长度上限。 */
export const SUMMARY_MAX = 200;

/**
 * 服务端评论正文的长度上限（一手：OneDev `server-core` `support/EntityComment.java`
 * `MAX_CONTENT_LEN = 100000`，且 `setContent` 用 `StringUtils.abbreviate(content, 100000)`
 * **静默截断**）。⇒ 超限**不能**等回读才发现：静默 abbreviate 会让"写成功"变成假象。
 */
export const MAX_COMMENT_CONTENT_LEN = 100_000;

export function validationError(
	message: string,
	hint: string,
	details?: Record<string, unknown>
): OneDevError {
	return new OneDevError(message, undefined, true, {
		code: "VALIDATION",
		hint,
		...(details === undefined ? {} : { details }),
	});
}

/** 摘要：折叠空白后按长度截断（服务端旧文无 REST 读口，摘要是唯一留档）。 */
export function summary(text: string, max: number): string {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** commentId 必须是正整数（brief.id），否则结构化报错且**零 HTTP**。 */
export function requireCommentId(value: unknown): number {
	const n = typeof value === "string" ? Number(value) : value;
	if (typeof n !== "number" || !Number.isInteger(n) || n < 1)
		throw validationError(
			`commentId 必须是 >=1 的整数（实际 ${JSON.stringify(value)}）`,
			"commentId 是评论 id（action=list 返回的 brief.id），不是工单号"
		);
	return n;
}

/** 读单条评论；404 转成点名 commentId 的 NOT_FOUND（不产生任何写入）。 */
export async function readComment(cli: OneDevClient, commentId: number): Promise<CommentRecord> {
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
export function assertWritable(
	rec: CommentRecord,
	commentId: number,
	issueId: number,
	me: number
): void {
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
