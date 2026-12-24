/**
 * issue scope apply 编排（pi-onedev#195 / 194b）。顺序即契约，见 `apply.ts` 头注。
 *
 * 两条硬约束贯穿全文：
 *   1. **零裸号**：建单时先写"全限定正文"（目标号未知 ⇒ 全部限定为源项目），拿到新号后
 *      在 provenance 步骤写成"新号正文 + provenance"——任何时刻目标正文里都没有裸 `#N`；
 *   2. **失败不静默**：步骤账（`steps`）逐段落账，中途失败把"已完成/失败/未开始"挂进
 *      错误信封的 `details.partial`（OneDevError.details 是进程内判据，不进 wire 信封）。
 */
import { type OneDevClient, OneDevError } from "../client.js";
import { transitionIssue } from "../issues/transition.js";
import { resolveProject } from "../projects.js";
import { analyzeAndFix } from "../text-hygiene.js";
import { type PlannedTarget, createOrReuseTargets } from "./apply-create.js";
import type {
	AppliedIssue,
	ApplyIssueResult,
	ApplyStep,
	ApplyStepName,
	LinkFailure,
	PartialEnvelope,
	RelocatedSource,
} from "./apply-types.js";
import {
	addNativeLink,
	existingLinkKeys,
	linkKey,
	migrateState,
	postComment,
	readIssueLinks,
	readMigratedCommentIds,
	resolvePeerRef,
	writeDescription,
} from "./apply-writes.js";
import { copyAttachmentsForTargets, rewriteAttachmentUrls } from "./attachments.js";
import { commentMarker, migratedCommentBody } from "./comment-body.js";
import { type Snapshot, markerFor, readSnapshot } from "./plan-read.js";
import { type RefJob, aggregateRefs, precheckIdempotency } from "./plan-shared.js";
import { readTargetCatalog } from "./plan-specs.js";
import type { MigrateRequest } from "./plan-types.js";
import { type MigrationMarker, relocationPointerBody } from "./provenance.js";

export interface ApplyIssueOptions {
	/** 附件下载中转目录（调用方创建并清理）。 */
	workDir: string;
	/** relocate 关闭源单用的终态名（默认 Closed）。 */
	closedState?: string;
	/** 时间源（测试可注入；指针评论用它）。 */
	now?: () => string;
}

const STEP_ORDER: readonly ApplyStepName[] = [
	"snapshot",
	"idempotency",
	"create",
	"attachments",
	"refs",
	"comments",
	"links",
	"state",
	"provenance",
	"relocate",
];

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

export async function applyIssue(
	cli: OneDevClient,
	request: MigrateRequest,
	opts: ApplyIssueOptions
): Promise<ApplyIssueResult> {
	if (request.dryRun)
		throw validation(
			"applyIssue 只处理 dryRun:false（dryRun 走 migrateDryRun）",
			"零写入计划用 dryRun:true"
		);
	if (request.targetProject === undefined)
		throw validation("issue scope apply 需要 targetProject", '例如 targetProject:"dst/proj"');

	const steps: ApplyStep[] = [];
	const completed: ApplyStepName[] = [];
	let phase: ApplyStepName = "snapshot";
	let resume: { marker: string | null; targetRef: string | null } = {
		marker: null,
		targetRef: null,
	};
	const done = (step: ApplyStepName, detail: string | null = null): void => {
		completed.push(step);
		steps.push({ step, status: "done", detail });
	};
	const skip = (step: ApplyStepName, detail: string): void => {
		steps.push({ step, status: "skipped", detail });
	};
	const warnings: string[] = [];

	try {
		const target = await resolveProject(cli, request.targetProject);
		// confirm 与**解析出的**目标项目精确相等：不接受缩写/大小写变体（防误写）。
		if (request.confirm !== target.path)
			throw validation(
				`confirm 必须与解析出的目标项目精确相等：期望 ${JSON.stringify(target.path)}，实际 ${JSON.stringify(request.confirm)}（零写入）`,
				"confirm 是防误写的精确串：先用 dryRun 看 target.path，再原样作为 confirm"
			);
		const catalog = await readTargetCatalog(cli, target.path);
		const adminLikely = catalog.states !== null;
		if (!adminLikely)
			warnings.push(
				"author-preservation-degraded: 非管理员 token 不能指定评论 userId ⇒ 本人发布 + 首行标注原作者"
			);

		phase = "snapshot";
		const snapshots: Snapshot[] = [];
		for (const ref of request.refs) snapshots.push(await readSnapshot(cli, ref, request));
		done("snapshot", `${String(snapshots.length)} 张源单（评论按 (date,id) 升序）`);

		phase = "idempotency";
		const idem: Array<{ snap: Snapshot; marker: MigrationMarker; action: string }> = [];
		for (const snap of snapshots) {
			const marker = markerFor(snap);
			const item = await precheckIdempotency(cli, { id: target.id, path: target.path }, marker);
			if (item.action === "conflict")
				throw new OneDevError(
					`源快照已变化：${item.ref} 在目标项目已有 marker 但 sha8 不同（${item.hits.map((h) => h.ref).join(", ")}）`,
					undefined,
					true,
					{
						code: "CONFLICT",
						hint: "源单在迁移后被编辑过；先人工确认目标单是否要覆盖——本工具不静默覆盖既有迁移",
					}
				);
			if (!item.checked)
				warnings.push(
					`idempotency-precheck-unavailable: ${item.error ?? "原因未捕获"}（目标可能已有迁移，续跑前请人工确认）`
				);
			idem.push({ snap, marker, action: item.action });
		}
		done("idempotency", idem.map((x) => `${x.snap.brief.ref}=${x.action}`).join(", "));

		phase = "create";
		const targets: PlannedTarget[] = await createOrReuseTargets(cli, {
			idem,
			target: { id: target.id, path: target.path },
			catalog,
		});
		const last = targets[targets.length - 1];
		if (last !== undefined) resume = { marker: last.marker.raw, targetRef: last.ref };
		for (const t of targets) {
			if (t.iterations.outOfScope.length > 0)
				warnings.push(
					`iterations: ${t.snap.brief.ref} 的 ${t.iterations.outOfScope.join(", ")} 不在目标项目层级内（跨 fork root）⇒ 未排期`
				);
			if (t.iterations.error !== null)
				warnings.push(`iterations: ${t.snap.brief.ref} 排期失败（${t.iterations.error}）`);
			if (t.estimatedTime.status === "failed")
				warnings.push(
					`estimated-time: ${t.snap.brief.ref} 写入失败（${t.estimatedTime.detail ?? "原因未捕获"}）`
				);
			if (t.estimatedTime.status === "skipped" && t.estimatedTime.minutes === null)
				warnings.push(
					`estimated-time: ${t.snap.brief.ref} ownEstimatedTime 不可见 ⇒ 预估工时未迁移`
				);
		}
		done(
			"create",
			targets
				.map(
					(t) =>
						`${t.ref}${t.reused ? "（复用）" : "（新建）"} iterations=${String(t.iterations.applied.length)}/${String(t.iterations.source.length)} estimate=${t.estimatedTime.status}`
				)
				.join(", ")
		);

		phase = "attachments";
		const attachment = await copyAttachmentsForTargets(cli, {
			targets: targets.map((t) => ({ sourceRef: t.snap.brief.ref, targetRef: t.ref })),
			workDir: opts.workDir,
			include: request.includeAttachments,
			...(request.project === undefined ? {} : { defaultProject: request.project }),
		});
		if (attachment.failed > 0)
			warnings.push(`attachment: ${String(attachment.failed)} 条未复制（保留源 URL，可事后补传）`);
		done(
			"attachments",
			attachment.included
				? `${String(attachment.copied)}/${String(attachment.requested)} 已复制进目标 issue group`
				: "includeAttachments=false（保留源 URL）"
		);

		phase = "refs";
		const jobs: RefJob[] = [];
		const layout: Array<{ target: PlannedTarget; commentId: number | null }> = [];
		for (const t of targets) {
			const mapping = [{ from: t.snap.brief.number, to: t.number }];
			jobs.push({
				text: t.snap.description,
				sourceProject: t.snap.brief.project,
				mappings: mapping,
			});
			layout.push({ target: t, commentId: null });
			for (const c of t.snap.comments) {
				jobs.push({
					text: c.content ?? "",
					sourceProject: t.snap.brief.project,
					mappings: mapping,
				});
				layout.push({ target: t, commentId: c.id });
			}
		}
		const { section: refs, texts } = aggregateRefs(jobs, snapshots[0]?.brief.project ?? "");
		const rewritten = new Map<string, string>();
		layout.forEach((slot, i) => {
			const key =
				slot.commentId === null
					? `d:${String(slot.target.id)}`
					: `c:${String(slot.target.id)}:${String(slot.commentId)}`;
			rewritten.set(key, rewriteAttachmentUrls(texts[i] ?? "", attachment.urlMap));
		});
		done(
			"refs",
			`rewritten=${String(refs.rewritten)} qualified=${String(refs.qualified)} unresolved=${String(refs.unresolved)} typedQualified=${String(refs.typedQualified)}`
		);

		phase = "comments";
		const me = await cli.me();
		const commentCounts: Array<{ posted: number; skipped: number; total: number }> = [];
		for (const t of targets) {
			const existing = await readMigratedCommentIds(cli, t.ref, target.path);
			let posted = 0;
			let skipped = 0;
			for (const c of t.snap.comments) {
				if (existing.has(c.id)) {
					skipped += 1;
					continue;
				}
				const raw = rewritten.get(`c:${String(t.id)}:${String(c.id)}`) ?? "";
				const body = migratedCommentBody({
					content: analyzeAndFix(raw).fixed,
					authorUserId: c.userId ?? null,
					date: c.date ?? null,
					marker: commentMarker(t.snap.brief.ref, c.id),
				});
				await postComment(cli, {
					issueId: t.id,
					userId: adminLikely && typeof c.userId === "number" ? c.userId : me.id,
					content: body,
				});
				posted += 1;
			}
			commentCounts.push({ posted, skipped, total: t.snap.comments.length });
		}
		done(
			"comments",
			commentCounts.map((c) => `posted=${String(c.posted)} skipped=${String(c.skipped)}`).join(", ")
		);

		phase = "links";
		const links = {
			posted: 0,
			failed: 0,
			skipped: 0,
			existingSkipped: 0,
			dedupeChecked: true,
			failures: [] as LinkFailure[],
		};
		for (const t of targets) {
			// 幂等去重（评审 P2-1）：服务端不会对等价边去重 ⇒ 重跑前先读目标单的现有边。
			let existing = new Set<string>();
			try {
				existing = existingLinkKeys(await readIssueLinks(cli, t.id));
			} catch (err) {
				links.dedupeChecked = false;
				warnings.push(
					`link-dedupe-unavailable: ${t.ref} 的现有链接不可读（${err instanceof Error ? err.message : String(err)}）⇒ 本次不去重`
				);
			}
			for (const edge of t.snap.links) {
				const outgoing = edge.sourceId === t.snap.brief.id;
				const peerId = outgoing ? edge.targetId : edge.sourceId;
				if (peerId === t.snap.brief.id) {
					links.skipped += 1;
					continue;
				}
				const key = outgoing
					? linkKey(t.id, peerId, edge.specId)
					: linkKey(peerId, t.id, edge.specId);
				if (existing.has(key)) {
					// 同 (source,target,specId) 等价边已在目标单上：不重复建，计入 skipped。
					links.skipped += 1;
					links.existingSkipped += 1;
					continue;
				}
				try {
					const peer = await resolvePeerRef(cli, peerId);
					await addNativeLink(cli, {
						source: outgoing ? t.ref : peer.ref,
						target: outgoing ? peer.ref : t.ref,
						specId: edge.specId,
					});
					existing.add(key);
					links.posted += 1;
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					links.failed += 1;
					links.failures.push({ peer: `#${String(peerId)}`, specId: edge.specId, error: message });
					warnings.push(
						`link: #${String(peerId)} specId=${String(edge.specId)} 未建边（${message}）`
					);
				}
			}
		}
		done(
			"links",
			`posted=${String(links.posted)} failed=${String(links.failed)} skipped=${String(links.skipped)}（已存在 ${String(links.existingSkipped)}）`
		);

		phase = "state";
		const states: Array<{ status: "applied" | "noop" | "skipped"; detail: string | null }> = [];
		for (const t of targets) {
			const outcome = await migrateState(cli, {
				ref: t.ref,
				state: t.snap.brief.state,
				targetStates: catalog.states,
				defaultProject: target.path,
			});
			if (outcome.status === "skipped") warnings.push(`state: ${outcome.detail ?? "已跳过"}`);
			states.push(outcome);
		}
		done("state", states.map((s) => s.status).join(", "));

		phase = "provenance";
		for (const t of targets) {
			const body = `${rewritten.get(`d:${String(t.id)}`) ?? ""}\n\n${t.provenance}`;
			await writeDescription(cli, t.id, body);
		}
		done("provenance", `${String(targets.length)} 张正文写回（含 marker/provenance）`);

		phase = "relocate";
		let relocate: { sources: RelocatedSource[] } | null = null;
		if (request.mode === "relocate") {
			const closedState = opts.closedState ?? "Closed";
			const now = opts.now ?? (() => new Date().toISOString());
			const sources: RelocatedSource[] = [];
			for (const t of targets) {
				const hasPointer = t.snap.comments.some((c) =>
					(c.content ?? "").includes(`migrated-pointer-to:${t.ref}`)
				);
				const transition = await transitionIssue(
					cli,
					t.snap.brief.ref,
					closedState,
					undefined,
					request.project
				);
				const pointerId = hasPointer
					? null
					: await postComment(cli, {
							issueId: t.snap.brief.id,
							userId: me.id,
							content: relocationPointerBody({
								targetRef: t.ref,
								marker: t.marker.raw,
								now: now(),
							}),
						});
				sources.push({
					ref: t.snap.brief.ref,
					closed: transition.noop ? t.snap.brief.state === closedState : true,
					pointerCommentId: pointerId,
					detail: hasPointer ? "源单已有指针评论（续跑不重复）" : null,
				});
			}
			relocate = { sources };
			done("relocate", `${String(sources.length)} 张源单关闭 + 指针（永不删除）`);
		} else {
			skip("relocate", "mode=copy（源单不动）");
		}

		const issues: AppliedIssue[] = targets.map((t, i) => ({
			sourceRef: t.snap.brief.ref,
			ref: t.ref,
			number: t.number,
			id: t.id,
			reused: t.reused,
			comments: commentCounts[i] ?? { posted: 0, skipped: 0, total: 0 },
			fields: { applied: t.fields, skipped: t.skippedFields },
			iterations: t.iterations,
			estimatedTime: t.estimatedTime,
			state: {
				from: t.snap.brief.state,
				to: t.snap.brief.state,
				status: states[i]?.status ?? "skipped",
				detail: states[i]?.detail ?? null,
			},
			description: { written: true },
		}));
		return {
			scope: "issue",
			mode: request.mode,
			dryRun: false,
			status:
				attachment.failed > 0 ||
				links.failed > 0 ||
				targets.some(
					(target) => target.iterations.error !== null || target.estimatedTime.status === "failed"
				)
					? "partial"
					: "ok",
			target: { id: target.id, path: target.path },
			confirmTarget: target.path,
			issues,
			attachments: attachment,
			links,
			refs,
			relocate,
			steps,
			warnings,
			marker: targets[0]?.marker.raw ?? "",
		};
	} catch (err) {
		steps.push({
			step: phase,
			status: "failed",
			detail: err instanceof Error ? err.message : String(err),
		});
		throw partialFailure(err, phase, completed, resume);
	}
}

/**
 * 半迁移信封：OneDevError 的 `details` 是可变呈现层（`code`/`cause` 是 readonly 病因），
 * 所以**原地补**而不重建对象——重建会把 code/cause 一起写丢（#181 轮 5 的老病）。
 */
function partialFailure(
	err: unknown,
	failedStep: ApplyStepName,
	completed: readonly ApplyStepName[],
	resume: { marker: string | null; targetRef: string | null }
): never {
	const partial: PartialEnvelope = {
		code: "PARTIAL_APPLY",
		failedStep,
		completedSteps: [...completed],
		pendingSteps: STEP_ORDER.slice(STEP_ORDER.indexOf(failedStep) + 1),
		resume,
	};
	const message = err instanceof Error ? err.message : String(err);
	if (err instanceof OneDevError) {
		err.details = { ...(err.details ?? {}), partial };
		throw err;
	}
	throw new OneDevError(message, undefined, false, { code: "UNKNOWN", details: { partial } });
}
