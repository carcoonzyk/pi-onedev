import { listIssueAttachments } from "../attachments/list.js";
/** 迁移 dry-run 的只读快照读取（pi-onedev#196）：issue 详情 / 字段 / 评论 / 链接 / 附件。 */
import type { OneDevClient } from "../client.js";
import { MAX_COMMENT_WINDOW, listComments } from "../comments.js";
import { parseIssueRef } from "../format.js";
import { getIssueFields } from "../issues/read.js";
import { pathOfProjectId, resolveIssue } from "../issues/ref.js";
import { listIssueIterations } from "../iterations.js";
import type { IssueFields, IssueLink } from "../types.js";
import { buildAttachmentsSection } from "./plan-shared.js";
import type { AttachmentsSection, MigrateRequest, SourceBrief } from "./plan-types.js";
import { type MigrationMarker, migrationMarker, sourceSnapshotDigest } from "./provenance.js";

interface IssueDetailRow {
	description?: string | null;
	confidential?: boolean;
	submitDate?: string | null;
	submitterId?: number | null;
	/**
	 * `GET /issues/{id}` 里的 ownEstimatedTime：仅当 token 可访问时间跟踪时才在（服务端
	 * `getIssueMap` 会删掉该键）。缺失 ⇒ 不可读，**不冒充 0**（评审 P1-1）。
	 */
	ownEstimatedTime?: number | null;
}
interface RawComment {
	id: number;
	userId?: number | null;
	date?: string | null;
	content?: string;
	revisionCount?: number;
}
interface SourceIteration {
	id: number;
	name: string;
	/** 迭代所属项目路径（服务端排期判据：迭代项目必须是工单项目的自/祖先）。 */
	projectPath: string | null;
}

export interface Snapshot {
	brief: SourceBrief;
	description: string;
	/** 密级（apply 用它决定是否走已验证的 POST /issues/{id}/confidential）。 */
	confidential: boolean;
	submitDate: string | null;
	submitterId: number | null;
	fields: IssueFields;
	comments: RawComment[];
	links: IssueLink[];
	/** 源迭代排期（评审 P1-1：零损失项，不得静默丢）。 */
	iterations: SourceIteration[];
	/** 迭代读取失败原因（dry-run 降级项，不弄死计划）。 */
	iterationsError: string | null;
	/** 源 ownEstimatedTime（分钟）；null = 未设置或不可读。 */
	estimatedTime: number | null;
	/** wire 是否暴露 ownEstimatedTime（time tracking 可见性）。 */
	estimatedTimeVisible: boolean;
}

function projectOf(ref: string, request: MigrateRequest): string {
	const parsed = parseIssueRef(ref);
	if (parsed.projectPath !== null) return parsed.projectPath;
	if (request.project !== undefined && request.project.length > 0) return request.project;
	throw new Error(`migrate/plan: 裸引用 "${ref}" 需要 project 作用域`);
}

export function parsedProject(ref: string): string | null {
	return parseIssueRef(ref).projectPath;
}

/**
 * 读全部评论：复用 #191 的 listComments 窗口，按 (date,id) 升序。
 * 导出给 apply 复用**同一个**排序判据（不写第二套比较器）。
 */
export async function readAllComments(
	cli: OneDevClient,
	ref: string,
	defaultProject?: string
): Promise<RawComment[]> {
	const out: RawComment[] = [];
	for (let offset = 0; ; ) {
		const page = await listComments(cli, {
			ref,
			...(defaultProject === undefined ? {} : { defaultProject }),
			limit: MAX_COMMENT_WINDOW,
			offset,
		});
		out.push(...(page.comments as RawComment[]));
		offset += page.comments.length;
		if (page.comments.length === 0 || offset >= page.totalCount) break;
	}
	return out;
}

export async function readSnapshot(
	cli: OneDevClient,
	ref: string,
	request: MigrateRequest
): Promise<Snapshot> {
	const scopeProject = projectOf(ref, request);
	const wire = await resolveIssue(cli, ref, request.project);
	const path =
		parsedProject(ref) ?? (await pathOfProjectId(cli, Number(wire.projectId))) ?? scopeProject;
	const detail = await cli.get<IssueDetailRow>(`/issues/${String(wire.id)}`);
	const fields = await getIssueFields(cli, wire.id);
	const comments = await readAllComments(cli, ref, request.project);
	const links = await cli.get<IssueLink[]>(`/issues/${String(wire.id)}/links`);
	// 排期：读取失败只降级（dry-run 不能因排期不可读而死；apply 也不会瞎猜）。
	let iterations: SourceIteration[] = [];
	let iterationsError: string | null = null;
	try {
		const listed = await listIssueIterations(cli, {
			ref,
			...(request.project === undefined ? {} : { defaultProject: request.project }),
		});
		iterations = listed.iterations.map((it) => ({
			id: it.id,
			name: it.name,
			projectPath: it.project?.path ?? null,
		}));
	} catch (err) {
		iterationsError = err instanceof Error ? err.message : String(err);
	}
	const estimatedTime =
		typeof detail.ownEstimatedTime === "number" ? detail.ownEstimatedTime : null;
	return {
		brief: {
			ref: `${path}#${String(wire.number)}`,
			number: wire.number,
			id: wire.id,
			project: path,
			title: wire.title,
			state: wire.state,
		},
		description: typeof detail.description === "string" ? detail.description : "",
		confidential: detail.confidential === true || wire.confidential === true,
		submitDate: detail.submitDate ?? wire.submitDate ?? null,
		submitterId: detail.submitterId ?? wire.submitterId ?? null,
		fields,
		comments,
		links: Array.isArray(links) ? links : [],
		iterations,
		iterationsError,
		estimatedTime,
		estimatedTimeVisible: typeof detail.ownEstimatedTime === "number",
	};
}

/** 源快照摘要 → 幂等 marker（sha8 = 键序无关快照摘要）。 */
export function markerFor(snapshot: Snapshot): MigrationMarker {
	const sha8 = sourceSnapshotDigest({
		ref: snapshot.brief.ref,
		number: snapshot.brief.number,
		title: snapshot.brief.title,
		description: snapshot.description,
		fields: snapshot.fields,
		comments: snapshot.comments.map((c) => ({
			id: c.id,
			date: c.date ?? null,
			rev: c.revisionCount ?? 0,
		})),
		links: snapshot.links.map((l) => ({ s: l.sourceId, t: l.targetId, spec: l.specId })),
		iterations: snapshot.iterations.map((it) => ({ id: it.id, project: it.projectPath })),
		estimatedTime: snapshot.estimatedTime,
	});
	return {
		project: snapshot.brief.project,
		number: snapshot.brief.number,
		sha8,
		raw: migrationMarker({ project: snapshot.brief.project, number: snapshot.brief.number, sha8 }),
	};
}

/** 附件清单失败不能弄死 dry-run：返回分节 + 失败标记。 */
export async function safeAttachments(
	cli: OneDevClient,
	ref: string,
	defaultProject: string | undefined,
	include: boolean,
	keep?: (referencedBy: string[]) => boolean
): Promise<{ section: AttachmentsSection; ok: boolean }> {
	if (!include) {
		return { section: buildAttachmentsSection(null, { included: false, error: null }), ok: true };
	}
	try {
		const list = await listIssueAttachments(cli, {
			ref,
			...(defaultProject === undefined ? {} : { defaultProject }),
		});
		return {
			section: buildAttachmentsSection(list, {
				included: true,
				error: null,
				...(keep === undefined ? {} : { keep }),
			}),
			ok: true,
		};
	} catch (err) {
		return {
			section: buildAttachmentsSection(null, {
				included: true,
				error: err instanceof Error ? err.message : String(err),
			}),
			ok: false,
		};
	}
}
