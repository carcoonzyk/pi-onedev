/**
 * 评论**生命周期策略层**：edit / delete（pi-onedev#98 / #99）。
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
 * ⇒「账本不可篡改」只能在这里（插件策略层）保证，于是本模块的两条铁律：
 *   - **edit** = 就地改 + **同事务追加一条 append-only 更正评论**（写不进去就回滚旧文）；
 *   - **delete** = **默认关闭** + 显式 reason + 拒删决议/更正/墓碑 + 删除后**必留墓碑**。
 *
 * 为什么单独成文件：这两个动作的策略门（校验 / 留痕 / 回滚 / 护栏正则）体量与
 * `comments.ts`（add / list）同级，塞回去会把那个文件推过 500 行硬线（#45 尺寸门禁）。
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { translateInPlace } from "./errors.js";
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
		// 🔴 pi-onedev#181 轮 5：写已落地、补偿写失败 —— **原地**翻译，抛出的就是这次失败的那个对象，
		// `cause`/`code` 物理上还在（诊断面要能看见"其实是取消还是上游 5xx"）。
		//
		// 🔴 轮 4（review r3 / P2-1）：这里**不再**显式覆写 `code`。信封 code 是病因的函数，wire 上
		// 只搬 `cause.code`；覆写会让同一失败在进程内说 UPSTREAM、经 daemon 说 CANCELLED（生产只走
		// UDS ⇒ 调用方拿到的永远是后一个）。现在三面同源：取消 ⇒ CANCELLED、上游 5xx ⇒ UPSTREAM；
		// "编辑已生效 / 必须成对落地"由 message + 这条 hint 承担。
		throw translateInPlace(err, {
			hint: "编辑必须与更正评论成对落地；单边成功即破坏可追溯性",
			message: (msg) =>
				`就地编辑已生效但更正评论写入失败（${msg}）；回滚旧文${rolledBack ? "成功" : "**失败——账本已处于无痕篡改态，请立即手工追加说明**"}`,
		});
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
	assertNotTombstone(target, commentId);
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
function assertNotTombstone(rec: CommentRecord, commentId: number): void {
	if (!rec.content.includes(TOMBSTONE_MARKER)) return;
	throw validationError(
		`拒绝删除评论 #${commentId}：它是墓碑评论（${TOMBSTONE_MARKER}），不可再删（防递归擦除）`,
		"墓碑是删除留下的唯一痕迹；允许删墓碑等于允许递归擦除审计流"
	);
}

/** 命中任一决议特征 ⇒ 拒删，并把**命中的那段特征**回显出来（判词可点名）。 */
function assertNoLedgerMark(rec: CommentRecord, commentId: number, patterns: RegExp[]): void {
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
function tombstoneBody(p: { commentId: number; target: CommentRecord; reason: string }): string {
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
