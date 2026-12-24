/**
 * 评论**删除策略层**（pi-onedev#99）；编辑的适配器已搬到 `./comments/edit.ts`（#193），
 * 这里只**再导出**，`src/tools/comment.ts` 的 import 面保持不变。
 *
 * ---------------------------------------------------------------------------
 * 为什么删除必须单独一层（#88 实测已经把服务端的底牌全部翻开）
 * ---------------------------------------------------------------------------
 * 服务端对一个「不可篡改账本」所需要的三样东西**全都不给**：
 *   - 编辑通道存在，但走 `POST /issue-comments/{id}`（PATCH/PUT 实测 405），body 是
 *     **裸 content 字符串**，且**零审计**：`GET /issues/{id}/changes` 里 0 痕迹，
 *     旧文只落内部 `IssueCommentRevision` 表，`/revisions`、`/history` 实测 404（无读口）。
 *   - 删除是 `dao.remove` **硬删**：行消失、`GET` 回 404，changes 只留一条**不含原文**的
 *     `IssueCommentRemoveData`。原文不可回收。
 *   - minimize / hide **0 处**（属「不可能」，非「未研究」）。
 *
 * ⇒「账本不可篡改」只能在这里（插件策略层）保证，于是本模块的铁律是：
 *   - **delete** = **默认关闭** + 显式 reason + 拒删决议/更正/墓碑 + 删除后**必留墓碑**。
 *
 * 评论记录的投影与写前校验在 `./comments/shared.ts`（与编辑适配器共用**同一份**判据，
 * 不写第二份）；编辑的完整顺序与三态补偿见 `./comments/edit.ts` 头注。
 */

import { type OneDevClient, OneDevError } from "./client.js";
import {
	assertWritable,
	readComment,
	requireCommentId,
	validationError,
} from "./comments/shared.js";
import { translateInPlace } from "./errors.js";
import { resolveIssue } from "./issues.js";

export { editComment } from "./comments/edit.js";

// ---------------------------------------------------------------------------
// pi-onedev#99: 删除策略门（硬删 + 原文不可回收 ⇒ 默认关闭、必留墓碑）
// ---------------------------------------------------------------------------

/** 开启删除的开关（只认 `"1"` / `"true"`，大小写敏感；其余一律视为关闭）。 */
export const DELETE_ENABLE_ENV = "PI_ONEDEV_ALLOW_COMMENT_DELETE";
/** 追加拒删正则列表（**每行一条**；不按逗号切分，否则 `{2,3}` 这类正则会被切碎）。 */
const DELETE_GUARD_RES_ENV = "PI_ONEDEV_COMMENT_DELETE_GUARD_RES";
/** 墓碑标记：服务端零审计 ⇒ 它是「这条评论是删除痕迹」的唯一机器可识别锚点。 */
const TOMBSTONE_MARKER = "<!-- pi-onedev:tombstone -->";
/** reason 长度下限（边界精确：9 红 / 10 绿）。 */
export const MIN_DELETE_REASON = 10;
/** 默认拒删特征：wayfinder 决议 / 地图索引 / 更正痕迹。 */
const DEFAULT_LEDGER_GUARD_RES = [
	"##\\s*【判定】",
	"##\\s*决议",
	"##\\s*Decisions so far",
	"wayfinder:map",
	"##\\s*【更正】",
];

export interface DeleteCommentParams {
	ref: string;
	commentId: number;
	/** 删除理由（非空且 >= {@link MIN_DELETE_REASON} 字符）。 */
	reason: string;
	defaultProject?: string;
}

export interface DeleteCommentResult {
	/** 被删除的评论 id。 */
	id: number;
	issue: number;
	/** 删除后追加的墓碑评论 id（不含原文的唯一痕迹）。 */
	tombstoneId: number;
	reason: string;
}

/**
 * 删除一条评论 —— **默认关闭**（#99）。合法删除必须同时满足：
 * 1. 环境变 {@link DELETE_ENABLE_ENV} 显式开启；2. reason 长度达标；
 * 3. 正文不命中决议特征；4. 目标不是墓碑（防递归擦除）。
 * 任一不满足 ⇒ 报错且**零 DELETE**；成功 ⇒ 立刻追加一条**不含原文**的墓碑评论。
 */
export async function deleteComment(
	cli: OneDevClient,
	p: DeleteCommentParams,
	env: NodeJS.ProcessEnv = process.env
): Promise<DeleteCommentResult> {
	assertDeleteEnabled(env);
	const reason = typeof p.reason === "string" ? p.reason.trim() : "";
	if (reason.length < MIN_DELETE_REASON)
		throw validationError(
			`删除必须给显式 reason（>= ${MIN_DELETE_REASON} 字符，实际 ${reason.length}）`,
			"删除是服务端硬删（#88：dao.remove），原文不可回收；reason 会写进墓碑并永久留在审计流里"
		);
	const patterns = ledgerGuardPatterns(env);
	const commentId = requireCommentId(p.commentId);

	const me = await cli.me();
	const wire = await resolveIssue(cli, p.ref, p.defaultProject);
	const target = await readComment(cli, commentId);
	assertWritable(target, commentId, wire.id, me.id);
	await assertNotTombstone(target, commentId);
	assertNoLedgerMark(target, commentId, patterns);

	await cli.del(`/issue-comments/${commentId}`);

	// 删除落地后**立刻**留痕：墓碑写不进去 ⇒ 响亮报错（此时原文已不可回收）。
	let tombstoneId: number;
	try {
		const created = await cli.post("/issue-comments", {
			issueId: wire.id,
			userId: me.id,
			content: tombstoneBody({ commentId, target, reason }),
		});
		tombstoneId = Number(created);
	} catch (err) {
		// 同上：删除已落地（不可逆）+ 墓碑写失败 ⇒ 病因（cause）必须保留，**不覆写 code**
		// （轮 4 / P2-1：信封 code 与 wire 同源；取消 ⇒ CANCELLED、上游 5xx ⇒ UPSTREAM）。
		throw translateInPlace(err, {
			hint: "删除不可逆；墓碑是唯一痕迹，必须在同一次调用里落地",
			message: (msg) =>
				`评论 #${commentId} 已硬删除但墓碑写入失败（${msg}）：该删除**无任何痕迹**，请立即手工在该工单追加说明`,
		});
	}
	return { id: commentId, issue: wire.number, tombstoneId, reason };
}

function assertDeleteEnabled(env: NodeJS.ProcessEnv): void {
	const v = env[DELETE_ENABLE_ENV];
	if (v === "1" || v === "true") return;
	throw new OneDevError(
		`评论删除默认关闭：服务端 DELETE 是**硬删**（#88 实测 dao.remove，原文不可回收）。要开启请显式设 ${DELETE_ENABLE_ENV}=1（当前 ${JSON.stringify(v)}）`,
		undefined,
		true,
		{
			code: "VALIDATION",
			hint: "开启前确认目标评论不含 wayfinder 决议（含则拒删）；每次删除都会追加一条不含原文的墓碑评论，且墓碑自身不可再删",
		}
	);
}

/** 默认集合 + 环境追加的正则；任一非法 ⇒ VALIDATION fail-closed（绝不静默忽略）。 */
function ledgerGuardPatterns(env: NodeJS.ProcessEnv): RegExp[] {
	const extra = (env[DELETE_GUARD_RES_ENV] ?? "")
		.split("\n")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	return [...DEFAULT_LEDGER_GUARD_RES, ...extra].map((src) => {
		try {
			return new RegExp(src);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw validationError(
				`拒删规则里有非法正则 ${JSON.stringify(src)}（${msg}）：${DELETE_GUARD_RES_ENV} 每行一条`,
				"fail-closed：规则读不懂时宁可不删，也不拿残缺规则去硬删账本"
			);
		}
	});
}

/** 墓碑自身不可再删（防递归擦除审计流）。 */
function assertNotTombstone(rec: { content: string }, commentId: number): void {
	if (!rec.content.includes(TOMBSTONE_MARKER)) return;
	throw validationError(
		`拒绝删除评论 #${commentId}：它是墓碑评论（${TOMBSTONE_MARKER}），不可再删（防递归擦除）`,
		"墓碑是删除留下的唯一痕迹；允许删墓碑等于允许递归擦除审计流"
	);
}

/** 命中任一决议特征 ⇒ 拒删，并把**命中的那段特征**回显出来（判词可点名）。 */
function assertNoLedgerMark(rec: { content: string }, commentId: number, patterns: RegExp[]): void {
	for (const re of patterns) {
		const m = re.exec(rec.content);
		if (m === null) continue;
		throw validationError(
			`拒绝删除评论 #${commentId}：正文命中 wayfinder 决议特征 ${JSON.stringify(m[0])}（规则 /${re.source}/）`,
			"决议评论是不可篡改工程账本：写错了请用 action=edit 就地改正（会自动追加更正评论），不要删"
		);
	}
}

/** 墓碑正文：含 id / 作者 / 原评论时间 / reason，**不含原文**。 */
function tombstoneBody(p: {
	commentId: number;
	target: { userId?: number; date?: string };
	reason: string;
}): string {
	return [
		TOMBSTONE_MARKER,
		"## 【墓碑】评论已删除",
		"",
		`- 被删评论 id: ${p.commentId}`,
		`- 作者: userId: ${p.target.userId ?? "未知"}`,
		`- 原评论时间: ${p.target.date ?? "未知"}`,
		`- 删除原因: ${p.reason}`,
		`- 删除时间: ${new Date().toISOString()}`,
		"",
		"> 服务端删除是**硬删**（#88 实测 `dao.remove`）：原文不可回收，changes 流只留一条不含原文的 `IssueCommentRemoveData`。本墓碑是唯一痕迹，**不含原文**，且墓碑自身不可再被本工具删除。",
	].join("\n");
}
