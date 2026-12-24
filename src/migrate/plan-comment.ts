/** comment scope 的 dry-run 计划（pi-onedev#196）：跨工单评论重建 + 引用改号。 */
import type { OneDevClient } from "../client.js";
import { pathOfProjectId, resolveIssue } from "../issues/ref.js";
import { resolveProject } from "../projects.js";
import { schemaIssueSettings } from "../schema-rules.js";
import { parsedProject, readSnapshot, safeAttachments } from "./plan-read.js";
import {
	type RefJob,
	aggregateRefs,
	baseDegradations,
	buildCommentsSection,
} from "./plan-shared.js";
import { emptySchedulingSection, emptySpecSection } from "./plan-specs.js";
import type { Blocker, MigrateReport, MigrateRequest, SourceBrief } from "./plan-types.js";

export async function commentDryRun(
	cli: OneDevClient,
	request: MigrateRequest
): Promise<MigrateReport> {
	if (request.targetRef === undefined) throw new Error("migrate/plan: comment scope 缺 targetRef");
	const source = await readSnapshot(cli, request.refs[0] as string, request);
	const targetWire = await readTargetBrief(cli, request.targetRef, request.project);
	const ids = request.commentIds ?? [];
	const selected = source.comments.filter((c) => ids.includes(c.id));
	const missingIds = ids.filter((id) => !source.comments.some((c) => c.id === id));
	const mappings = [{ from: source.brief.number, to: targetWire.number }];
	const jobs: RefJob[] = selected.map((c) => ({
		text: c.content ?? "",
		sourceProject: source.brief.project,
		mappings,
	}));
	const { section, perJob } = aggregateRefs(jobs, source.brief.project);
	const rewrittenById = new Map<number, boolean>(
		selected.map((c, i) => [c.id, (perJob[i] ?? 0) > 0])
	);
	const settings = await schemaIssueSettings(cli);
	const adminLikely = settings.ok;
	const selectedIds = new Set(selected.map((c) => c.id));
	const kept = await safeAttachments(
		cli,
		source.brief.ref,
		request.project,
		request.includeAttachments,
		(by) =>
			by.some((tag) => {
				const id = tag.startsWith("comment:") ? Number(tag.slice("comment:".length)) : Number.NaN;
				return selectedIds.has(id);
			})
	);
	const blockers: Blocker[] = [];
	if (missingIds.length > 0) {
		blockers.push({
			kind: "comment-ids-not-found",
			detail: `源单没有这些评论 id：${missingIds.join(", ")}（零写入，先核对 commentIds）`,
		});
	}
	if (source.brief.id === targetWire.id) {
		blockers.push({ kind: "target-equals-source", detail: "目标工单与源工单相同" });
	}
	const spec = emptySpecSection();
	const targetProject = await resolveProject(cli, targetWire.project);
	return {
		scope: "comment",
		mode: "copy",
		dryRun: true,
		includeAttachments: request.includeAttachments,
		target: { id: targetProject.id, path: targetProject.path },
		targetIssue: targetWire,
		sources: [source.brief],
		plan: {
			fields: spec.fields,
			states: spec.states,
			links: spec.links,
			comments: buildCommentsSection(source.comments, {
				selected: selected.map((c) => c.id),
				adminLikely,
				rewrittenById,
				missingIds,
			}),
			attachments: kept.section,
			refs: section,
			scheduling: emptySchedulingSection(),
			provenance: "",
			degradations: baseDegradations({
				adminLikely,
				attachments: request.includeAttachments,
				scope: "comment",
			}),
			blockers,
		},
		idempotency: {
			ref: source.brief.ref,
			marker: "",
			checked: false,
			query: null,
			error: null,
			hits: [],
			action: "unknown",
			items: [],
		},
		writes: {
			dryRun: true,
			performed: 0,
			planned: [
				"comments.create",
				...(request.includeAttachments ? ["attachments.upload"] : []),
				...(request.tombstone ? ["comments.tombstone"] : []),
				...(request.deleteSource ? ["comments.delete"] : []),
			],
		},
	};
}

async function readTargetBrief(
	cli: OneDevClient,
	ref: string,
	defaultProject?: string
): Promise<SourceBrief> {
	const wire = await resolveIssue(cli, ref, defaultProject);
	const path =
		parsedProject(ref) ??
		(await pathOfProjectId(cli, Number(wire.projectId))) ??
		defaultProject ??
		"unknown";
	return {
		ref: `${path}#${String(wire.number)}`,
		number: wire.number,
		id: wire.id,
		project: path,
		title: wire.title,
		state: wire.state,
	};
}
