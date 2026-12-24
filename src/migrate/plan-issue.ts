/** issue scope 的 dry-run 计划（pi-onedev#196）。只读；写方法被结构守卫禁止。 */
import type { OneDevClient } from "../client.js";
import { resolveProject } from "../projects.js";
import { type Snapshot, markerFor, readSnapshot, safeAttachments } from "./plan-read.js";
import { NON_PRESERVABLE, type RefJob } from "./plan-shared.js";
import {
	aggregateRefs,
	baseDegradations,
	buildCommentsSection,
	precheckIdempotency,
} from "./plan-shared.js";
import {
	buildFieldsSection,
	buildLinksSection,
	buildSchedulingSection,
	buildStatesSection,
	readTargetCatalog,
} from "./plan-specs.js";
import type {
	AttachmentsSection,
	Blocker,
	Degradation,
	IdempotencyItem,
	IdempotencySection,
	LinksSection,
	MigrateReport,
	MigrateRequest,
	RefsSection,
	TargetProjectBrief,
} from "./plan-types.js";
import { provenanceBlock } from "./provenance.js";

export async function issueDryRun(
	cli: OneDevClient,
	request: MigrateRequest
): Promise<MigrateReport> {
	if (request.targetProject === undefined)
		throw new Error("migrate/plan: issue scope 缺 targetProject");
	const target = await resolveProject(cli, request.targetProject);
	const catalog = await readTargetCatalog(cli, target.path);
	const snapshots: Snapshot[] = [];
	for (const ref of request.refs) snapshots.push(await readSnapshot(cli, ref, request));
	const mixedProjects = new Set(snapshots.map((s) => s.brief.project)).size > 1;
	const mappings = snapshots.map((s) => ({ from: s.brief.number, to: null as number | null }));
	const idemItems: IdempotencyItem[] = [];
	for (const [i, snap] of snapshots.entries()) {
		const item = await precheckIdempotency(
			cli,
			{ id: target.id, path: target.path },
			markerFor(snap)
		);
		const hitNumber = item.hits[0]?.number;
		if (!mixedProjects && hitNumber !== undefined) {
			(mappings[i] as { from: number; to: number | null }).to = hitNumber;
		}
		idemItems.push(item);
	}
	const refs = collectIssueRefs(snapshots, mappings);
	const comments = mergeComments(
		snapshots.map((snap, index) =>
			buildCommentsSection(snap.comments, {
				selected: null,
				adminLikely: catalog.states !== null,
				rewrittenById: refs.commentFlags[index] ?? new Map<number, boolean>(),
			})
		)
	);
	const attachments: AttachmentsSection[] = [];
	for (const snap of snapshots) {
		attachments.push(
			(await safeAttachments(cli, snap.brief.ref, request.project, request.includeAttachments))
				.section
		);
	}
	const degradations: Degradation[] = [
		...catalog.degradations,
		...baseDegradations({
			adminLikely: catalog.states !== null,
			attachments: request.includeAttachments,
			scope: "issue",
		}),
	];
	const blockers: Blocker[] = [];
	const scheduling = buildSchedulingSection(snapshots[0] as Snapshot, target.path);
	if (scheduling.iterations.error !== null)
		degradations.push({
			kind: "iteration-scheduling-unreadable",
			detail: `GET /issues/{id}/iterations 不可读（${scheduling.iterations.error}）⇒ apply 不会排期，不瞎猜`,
		});
	const outOfScope = scheduling.iterations.items.filter((i) => i.targetCompatible === false);
	if (outOfScope.length > 0)
		degradations.push({
			kind: "iteration-out-of-target-hierarchy",
			detail: `${outOfScope
				.map((i) => `#${String(i.id)}（${i.projectPath ?? "未知项目"}）`)
				.join(", ")} 不在目标项目 ${target.path} 的自/祖先层级内（跨 fork root）⇒ 只报告，不猜测`,
		});
	if (!scheduling.estimatedTime.visible)
		degradations.push({
			kind: "estimated-time-unreadable",
			detail:
				"ownEstimatedTime 不在 GET /issues/{id} 里（time tracking 未启用或无权限）⇒ 预估工时降级为不可搬",
		});
	if (mixedProjects) {
		blockers.push({
			kind: "mixed-source-projects",
			detail: `跨项目多源时 #N 无法按号码消歧（${[...new Set(snapshots.map((s) => s.brief.project))].join(", ")}）⇒ 全部参考文献限定为源项目`,
		});
	}
	for (const item of idemItems) {
		if (item.action === "conflict") {
			blockers.push({
				kind: "source-changed-since-migration",
				detail: `${item.ref} 已有 marker，但 sha8 与当前源快照不同（目标 ${item.hits.map((h) => h.ref).join(", ")}）`,
			});
		}
		if (!item.checked) {
			degradations.push({
				kind: "idempotency-precheck-unavailable",
				detail: `幂等预检失败（query: ${item.query ?? "n/a"}；原因: ${item.error ?? "未捕获"}）；apply 前必须人工确认目标无既有迁移`,
			});
		}
	}
	if (snapshots.length > 1) {
		degradations.push({
			kind: "multi-source-sections-first-only",
			detail: "fields/states 分节按第一张源单展示；多源请逐张跑 dry-run 核对",
		});
	}
	const first = snapshots[0] as Snapshot;
	const targetBrief: TargetProjectBrief = { id: target.id, path: target.path };
	return {
		scope: "issue",
		mode: request.mode,
		dryRun: true,
		includeAttachments: request.includeAttachments,
		target: targetBrief,
		targetIssue: null,
		sources: snapshots.map((s) => s.brief),
		plan: {
			fields: buildFieldsSection(first.fields, catalog),
			states: buildStatesSection(first.brief.state, catalog),
			links: mergeLinks(
				snapshots.map((snap) => buildLinksSection(snap.links, snap.brief.id, catalog))
			),
			comments,
			attachments: mergeAttachments(attachments),
			refs: refs.section,
			scheduling,
			provenance: provenanceBlock({
				marker: markerFor(first).raw,
				sourceRef: first.brief.ref,
				submittedAt: first.submitDate,
				submitter: first.submitterId === null ? null : `user#${String(first.submitterId)}`,
				nonPreservable: NON_PRESERVABLE,
			}),
			degradations,
			blockers,
		},
		idempotency: idempotencySection(idemItems),
		writes: { dryRun: true, performed: 0, planned: plannedWrites(request, snapshots.length) },
	};
}

function collectIssueRefs(
	snapshots: Snapshot[],
	mappings: Array<{ from: number; to: number | null }>
): { section: RefsSection; commentFlags: Map<number, boolean>[] } {
	const jobs: RefJob[] = [];
	const commentFlags: Map<number, boolean>[] = snapshots.map(() => new Map());
	for (const [i, snap] of snapshots.entries()) {
		jobs.push({ text: snap.description, sourceProject: snap.brief.project, mappings });
		for (const c of snap.comments) {
			jobs.push({ text: c.content ?? "", sourceProject: snap.brief.project, mappings });
			commentFlags[i]?.set(c.id, false);
		}
	}
	const { section, perJob } = aggregateRefs(jobs, snapshots[0]?.brief.project ?? "");
	let cursor = 0;
	for (const [i, snap] of snapshots.entries()) {
		cursor += 1;
		for (const c of snap.comments) {
			commentFlags[i]?.set(c.id, (perJob[cursor] ?? 0) > 0);
			cursor += 1;
		}
	}
	return { section, commentFlags };
}

function mergeAttachments(sections: AttachmentsSection[]): AttachmentsSection {
	const first = sections[0] as AttachmentsSection;
	if (sections.length === 1) return first;
	return {
		...first,
		total: sections.reduce((n, s) => n + (s.total ?? 0), 0),
		items: sections.flatMap((s) => s.items),
		invalidRefs: sections.flatMap((s) => s.invalidRefs),
		error: sections.find((s) => s.error !== null)?.error ?? null,
	};
}

function mergeLinks(sections: LinksSection[]): LinksSection {
	const first = sections[0] as LinksSection;
	return {
		...first,
		total: sections.reduce((n, s) => n + s.total, 0),
		items: sections.flatMap((s) => s.items),
	};
}

function mergeComments(
	sections: ReturnType<typeof buildCommentsSection>[]
): ReturnType<typeof buildCommentsSection> {
	const first = sections[0] as ReturnType<typeof buildCommentsSection>;
	return {
		...first,
		total: sections.reduce((n, s) => n + s.total, 0),
		items: sections.flatMap((s) => s.items).slice(0, 50),
		itemsTruncated: sections.some((s) => s.itemsTruncated),
	};
}

function idempotencySection(items: IdempotencyItem[]): IdempotencySection {
	const first = items[0] as IdempotencyItem;
	const actions = new Set(items.map((i) => i.action));
	const action = actions.has("conflict")
		? "conflict"
		: actions.has("reuse")
			? "reuse"
			: actions.has("unknown")
				? "unknown"
				: "create";
	return { ...first, action, items };
}

function plannedWrites(request: MigrateRequest, sources: number): string[] {
	const out = ["issues.create", "comments.create"];
	if (request.includeAttachments) out.push("attachments.upload");
	out.push(
		"issue-links.create",
		"issues.state-transition",
		"issues.set-iterations",
		"issues.set-estimated-time"
	);
	if (request.mode === "relocate") out.push("issues.close", "comments.add(pointer)");
	out.push(`issues.create x${String(sources)}`);
	return [...new Set(out)];
}
