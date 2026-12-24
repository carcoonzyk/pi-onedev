/**
 * apply 唯一入口（pi-onedev#195 / 194b）：按 scope 分派到 issue 编排或评论搬运。
 *
 * 写入顺序（issue scope，**顺序即契约**）：
 *   snapshot → idempotency → create → attachments → refs → comments → links → state → provenance → relocate
 *
 * 🔴 与 #194 §3 的一处**有据**调整：附件复制排在评论之前——URL 映射必须先于评论正文成形，
 * 否则只能事后编辑已发布的评论（管理员 token 下那些评论的作者是原作者，插件策略层不允许
 * 改他人的文）。其余顺序逐项对齐工单正文。
 */
import type { OneDevClient } from "../client.js";
import { OneDevError } from "../client.js";
import { moveComments } from "../comments/move.js";
import { applyIssue } from "./apply-issue.js";
import type { ApplyResult } from "./apply-types.js";
import type { MigrateRequest } from "./plan-types.js";

export interface ApplyOptions {
	/** 附件下载中转目录（调用方创建并清理）。 */
	workDir: string;
	/** relocate 关闭源单用的终态名（默认 Closed）。 */
	closedState?: string;
	now?: () => string;
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

export async function migrateApply(
	cli: OneDevClient,
	request: MigrateRequest,
	opts: ApplyOptions
): Promise<ApplyResult> {
	if (request.dryRun)
		throw validation(
			"migrateApply 只处理 dryRun:false（dryRun 走 migrateDryRun）",
			"零写入计划用 dryRun:true"
		);
	if (request.scope === "issue")
		return applyIssue(cli, request, {
			workDir: opts.workDir,
			...(opts.closedState === undefined ? {} : { closedState: opts.closedState }),
			...(opts.now === undefined ? {} : { now: opts.now }),
		});
	if (request.commentIds === undefined || request.commentIds.length === 0)
		throw validation("comment scope 需要 commentIds", "列出要搬运的评论 id（brief.id）");
	if (request.targetRef === undefined)
		throw validation("comment scope 需要 targetRef", '例如 targetRef:"dst/proj#500"');
	if (request.confirm === undefined)
		throw validation(
			`dryRun:false 必须提供 confirm:${JSON.stringify(request.targetRef)}`,
			"confirm 与解析出的目标引用精确相等才进入写入闸门"
		);
	return moveComments(cli, {
		ref: request.refs[0] as string,
		commentIds: request.commentIds,
		targetRef: request.targetRef,
		deleteSource: request.deleteSource,
		tombstone: request.tombstone,
		includeAttachments: request.includeAttachments,
		confirm: request.confirm,
		workDir: opts.workDir,
		...(request.project === undefined ? {} : { defaultProject: request.project }),
		...(opts.now === undefined ? {} : { now: opts.now }),
	});
}

export type { ApplyResult } from "./apply-types.js";
