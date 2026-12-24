/**
 * 评论跨工单搬运（pi-onedev#195 / 194b；契约 #189 §4 + 伞票 #194 §4）。
 *
 * 顺序（**顺序即契约**）：
 *   1. 校验层（零 HTTP）：confirm 精确相等、commentIds 非空、tombstone 依赖 deleteSource → 任一不满足即拒；
 *   2. 读源评论（`(date,id)` 升序，复用 #191 的 listComments 窗口）；
 *   3. **附件先复制进目标 issue 的 attachment group 再改 URL**（跨项目硬要求：目标项目的
 *      读者只能读目标 issue group 里的附件）；
 *   4. 目标单逐条 POST（管理员 token ⇒ `userId` = 原作者；否则本人发布 + 首行标注原作者）；
 *   5. `deleteSource:true` ⇒ **硬删**源条；墓碑默认不写（pi-onedev#243），仅 `tombstone:true`
 *      时**先写墓碑，再硬删**。硬删不再有环境门：显式参数即授权。
 *
 * 幂等：目标单上的 `<!-- pi-onedev:migrated-comment-from:{ref}:{id} -->` marker 命中即跳过 POST；
 * 但 `deleteSource:true` 的删除语义不会被跳过——已搬过但源条还在时，本次仍补删（是否补墓碑按本次
 * `tombstone` 参数），不把上次只复制的状态变成永久残留。
 */
import { type OneDevClient, OneDevError } from "../client.js";
import { pathOfProjectId, resolveIssue } from "../issues/ref.js";
import type {
	ApplyStep,
	ApplyStepName,
	MoveCommentsResult,
	MovedComment,
} from "../migrate/apply-types.js";
import { postComment, readMigratedCommentIds } from "../migrate/apply-writes.js";
import { copyIssueAttachments, rewriteAttachmentUrls } from "../migrate/attachments.js";
import { commentMarker, migratedCommentBody } from "../migrate/comment-body.js";
import { parsedProject, readAllComments } from "../migrate/plan-read.js";
import { type RefJob, aggregateRefs } from "../migrate/plan-shared.js";
import { schemaIssueSettings } from "../schema-rules.js";
import { analyzeAndFix } from "../text-hygiene.js";

export interface MoveCommentsParams {
	ref: string;
	commentIds: number[];
	targetRef: string;
	deleteSource: boolean;
	/** deleteSource:true 时是否先写墓碑（默认 false，不写）。 */
	tombstone: boolean;
	includeAttachments: boolean;
	/** 附件下载中转目录（调用方创建并清理）。 */
	workDir: string;
	/** confirm 必须与解析出的目标引用精确相等。 */
	confirm: string;
	defaultProject?: string;
	now?: () => string;
}

const COMMENT_STEPS: readonly ApplyStepName[] = [
	"snapshot",
	"attachments",
	"refs",
	"comments",
	"relocate",
];

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

function commentTombstone(p: {
	commentId: number;
	authorUserId: number | null;
	date: string | null;
	targetRef: string;
	now: string;
}): string {
	return [
		"<!-- pi-onedev:tombstone -->",
		"## 【墓碑】评论已迁移（pi-onedev migrate）",
		"",
		`- 被删评论 id: ${String(p.commentId)}`,
		`- 作者: userId: ${p.authorUserId === null ? "未知" : String(p.authorUserId)}`,
		`- 原评论时间: ${p.date ?? "未知"}`,
		`- 迁移目标: \`${p.targetRef}\``,
		"- 删除原因: deleteSource=true + tombstone=true，原文已复制到目标单",
		`- 删除时间: ${p.now}`,
		"",
		"> 服务端删除是**硬删**（#88 `dao.remove`）：原文不可回收。原文已在目标工单保留，本墓碑不含原文。",
	].join("\n");
}

export async function moveComments(
	cli: OneDevClient,
	params: MoveCommentsParams
): Promise<MoveCommentsResult> {
	const requested = params.deleteSource === true;
	const tombstoneRequested = params.tombstone === true;
	// ① 校验层：形态错误 / confirm 不匹配在第一次 HTTP 之前拒绝（零写入）。
	const ids = [...new Set(params.commentIds)];
	if (ids.length === 0) throw validation("commentIds 不能为空", "列出要搬运的评论 id（brief.id）");
	if (tombstoneRequested && !requested)
		throw validation(
			"tombstone:true 需要 deleteSource:true",
			"不硬删源评论时没有墓碑可写；默认 tombstone=false 不写墓碑"
		);

	const steps: ApplyStep[] = [];
	const completed: ApplyStepName[] = [];
	let phase: ApplyStepName = "snapshot";
	let targetRef = "";
	const warnings: string[] = [];
	const done = (step: ApplyStepName, detail: string): void => {
		completed.push(step);
		steps.push({ step, status: "done", detail });
	};

	try {
		const sourceWire = await resolveIssue(cli, params.ref, params.defaultProject);
		const sourcePath =
			parsedProject(params.ref) ??
			(await pathOfProjectId(cli, Number(sourceWire.projectId))) ??
			params.defaultProject ??
			"unknown";
		const sourceRef = `${sourcePath}#${String(sourceWire.number)}`;
		const targetWire = await resolveIssue(cli, params.targetRef, params.defaultProject);
		const targetPath =
			parsedProject(params.targetRef) ??
			(await pathOfProjectId(cli, Number(targetWire.projectId))) ??
			params.defaultProject ??
			"unknown";
		targetRef = `${targetPath}#${String(targetWire.number)}`;
		if (params.confirm !== targetRef)
			throw validation(
				`confirm 必须与解析出的目标引用精确相等：期望 ${JSON.stringify(targetRef)}，实际 ${JSON.stringify(params.confirm)}（零写入）`,
				"confirm 是防误写的精确串：comment scope 的目标是 targetRef 解析后的 {project}#{number}"
			);
		if (sourceWire.id === targetWire.id)
			throw validation(
				"目标工单与源工单相同：搬运到自身没有意义（且会重复刷评论）",
				"targetRef 指向另一张工单"
			);
		const comments = await readAllComments(cli, params.ref, params.defaultProject);
		const byId = new Map(comments.map((c) => [c.id, c]));
		const missing = ids.filter((id) => !byId.has(id));
		if (missing.length > 0)
			throw validation(
				`源单没有这些评论 id：${missing.join(", ")}（零写入）`,
				"评论 id 来自 comment list 的 brief.id；先用 action=list 核对 commentIds"
			);
		// 保留 (date,id) 升序（readAllComments 已按 #191 判据排好，这里只做筛选）。
		const selected = comments.filter((c) => ids.includes(c.id));
		done("snapshot", `${sourceRef} → ${targetRef}，选中 ${String(selected.length)} 条`);

		phase = "attachments";
		const selectedIds = new Set(selected.map((c) => c.id));
		const attachments = await copyIssueAttachments(cli, {
			sourceRef,
			targetRef,
			workDir: params.workDir,
			include: params.includeAttachments,
			...(params.defaultProject === undefined ? {} : { defaultProject: params.defaultProject }),
			keep: (referencedBy) =>
				referencedBy.some((tag) => {
					const id = tag.startsWith("comment:") ? Number(tag.slice("comment:".length)) : Number.NaN;
					return selectedIds.has(id);
				}),
		});
		if (attachments.failed > 0)
			warnings.push(`attachment: ${String(attachments.failed)} 条未复制（保留源 URL，可事后补传）`);
		done(
			"attachments",
			attachments.included
				? `${String(attachments.copied)}/${String(attachments.requested)} 已复制进 ${targetRef} 的 group`
				: "includeAttachments=false（保留源 URL）"
		);

		phase = "refs";
		const mapping = [{ from: sourceWire.number, to: targetWire.number }];
		const jobs: RefJob[] = selected.map((c) => ({
			text: c.content ?? "",
			sourceProject: sourcePath,
			mappings: mapping,
		}));
		const { section: refs, texts } = aggregateRefs(jobs, sourcePath);
		done(
			"refs",
			`rewritten=${String(refs.rewritten)} qualified=${String(refs.qualified)} unresolved=${String(refs.unresolved)}`
		);

		phase = "comments";
		const me = await cli.me();
		const existing = await readMigratedCommentIds(cli, targetRef, params.defaultProject);
		const moved: MovedComment[] = [];
		let posted = 0;
		let skipped = 0;
		// 管理员判据与 dry-run 同源（/settings/issue 可读性），一次探针决定整批身份。
		const adminLikely = (await schemaIssueSettings(cli)).ok;
		if (!adminLikely)
			warnings.push(
				"author-preservation-degraded: 非管理员 token 不能指定评论 userId ⇒ 本人发布 + 首行标注原作者"
			);
		for (const [index, comment] of selected.entries()) {
			if (existing.has(comment.id)) {
				skipped += 1;
				continue;
			}
			const rewritten = rewriteAttachmentUrls(texts[index] ?? "", attachments.urlMap);
			const body = migratedCommentBody({
				content: analyzeAndFix(rewritten).fixed,
				authorUserId: comment.userId ?? null,
				date: comment.date ?? null,
				marker: commentMarker(sourceRef, comment.id),
			});
			const targetId = await postComment(cli, {
				issueId: targetWire.id,
				userId: adminLikely && typeof comment.userId === "number" ? comment.userId : me.id,
				content: body,
			});
			posted += 1;
			moved.push({ sourceId: comment.id, targetId, deleted: false, tombstoneId: null });
		}
		done("comments", `posted=${String(posted)} skipped=${String(skipped)}`);

		phase = "relocate";
		if (!requested) {
			steps.push({ step: "relocate", status: "skipped", detail: "deleteSource=false（源条保留）" });
		} else {
			const now = params.now ?? (() => new Date().toISOString());
			for (const comment of selected) {
				const entry = moved.find((m) => m.sourceId === comment.id);
				if (entry?.deleted === true) continue;
				// 只删「已经复制到目标」的源条：本次新发的，或上次已搬（marker 命中）的。
				if (entry === undefined && !existing.has(comment.id)) continue;
				let tombstoneId: number | null = null;
				if (tombstoneRequested) {
					tombstoneId = await postComment(cli, {
						issueId: sourceWire.id,
						userId: me.id,
						content: commentTombstone({
							commentId: comment.id,
							authorUserId: comment.userId ?? null,
							date: comment.date ?? null,
							targetRef,
							now: now(),
						}),
					});
				}
				await cli.del(`/issue-comments/${String(comment.id)}`);
				if (entry === undefined)
					moved.push({
						sourceId: comment.id,
						targetId: null,
						deleted: true,
						tombstoneId,
					});
				else {
					entry.deleted = true;
					entry.tombstoneId = tombstoneId;
				}
			}
			done(
				"relocate",
				`${String(moved.filter((m) => m.deleted).length)} 条源评论：${tombstoneRequested ? "先墓碑后硬删" : "直接硬删（无墓碑）"}`
			);
		}

		return {
			scope: "comment",
			dryRun: false,
			status: attachments.failed > 0 ? "partial" : "ok",
			source: sourceRef,
			target: targetRef,
			posted,
			skipped,
			comments: moved,
			attachments,
			refs,
			hardDelete: { requested, performed: moved.some((m) => m.deleted) },
			steps,
			warnings,
		};
	} catch (err) {
		steps.push({
			step: phase,
			status: "failed",
			detail: err instanceof Error ? err.message : String(err),
		});
		const partial = {
			code: "PARTIAL_APPLY" as const,
			failedStep: phase,
			completedSteps: [...completed],
			pendingSteps: COMMENT_STEPS.slice(COMMENT_STEPS.indexOf(phase) + 1),
			resume: { marker: null, targetRef: targetRef.length === 0 ? null : targetRef },
		};
		if (err instanceof OneDevError) {
			err.details = { ...(err.details ?? {}), partial };
			throw err;
		}
		throw new OneDevError(err instanceof Error ? err.message : String(err), undefined, false, {
			code: "UNKNOWN",
			details: { partial },
		});
	}
}
