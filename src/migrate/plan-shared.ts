/**
 * 迁移 dry-run 的共享构件（pi-onedev#196）：引用聚合、评论/附件分节、幂等只读预检。
 * 全部只读；写方法绝不出现（结构守卫会扫 `src/migrate/**` 的 post/put/del/request）。
 */
import type { OneDevClient } from "../client.js";
import { qv } from "../format.js";
import type { Issue } from "../types.js";
import type {
	AttachmentsSection,
	CommentItem,
	CommentsSection,
	Degradation,
	IdempotencyItem,
	RefsSection,
	TargetProjectBrief,
} from "./plan-types.js";
import { type MigrationMarker, findMigrationMarkers } from "./provenance.js";
import { type RefMapping, rewriteIssueRefs } from "./refs.js";

/** #189 §2 的"不可保留项"清单（写进 provenance 块）。 */
export const NON_PRESERVABLE = [
	"编号（目标项目重新发号）",
	"提交时间（迁移后为当前时间）",
	"提交人（迁移后为执行迁移的账号）",
	"评论时间（只能文本化进评论首行）",
	"评论编辑历史（无 REST 读口）",
	"变更历史（只能转文本附录）",
	"工作日志的时间与作者",
	"movedTo / movedFrom stub",
	"操作的原子性（N 次 POST，只能靠 marker 续跑）",
] as const;

const COMMENT_ITEMS_CAP = 50;

export function baseDegradations(opts: {
	adminLikely: boolean;
	attachments: boolean;
	scope: "issue" | "comment";
}): Degradation[] {
	const out: Degradation[] = [];
	if (opts.scope === "issue") {
		out.push(
			{ kind: "number-reissued", detail: "目标项目重新发号；旧号只剩 provenance 文本" },
			{ kind: "submit-date-lost", detail: "提交时间不可写（服务端为当前时间）" },
			{ kind: "submitter-replaced", detail: "submitter 恒为执行迁移的 token 持有者" },
			{ kind: "change-history-text-only", detail: "变更历史只能转文本附录，不再是可交互时间线" },
			{ kind: "atomicity-none", detail: "N 次 POST，中途失败只能按 marker 续跑，不能回滚" }
		);
	}
	out.push(
		{ kind: "comment-time-text-only", detail: "评论 date 是 READ_ONLY；原时间只能写进首行" },
		{ kind: "comment-history-lost", detail: "IssueCommentRevision 无 REST 读口" }
	);
	if (!opts.adminLikely) {
		out.push({
			kind: "author-preservation-degraded",
			detail: `非管理员 token 不能指定评论 userId ⇒ 降级为本人发布并首行标注原作者（${ADMIN_BASIS}）`,
		});
	}
	if (opts.attachments) {
		out.push({
			kind: "attachment-url-rewritten",
			detail: "附件只能重上传到目标 issue 的 attachment group，URL/UUID 会变",
		});
	}
	return out;
}
const ADMIN_BASIS = "以 /settings/issue 可读性推断 admin";

export interface RefJob {
	text: string;
	sourceProject: string;
	mappings: RefMapping[];
}

/** 逐段改写并聚合：计数是全域的，明细按上限截断；返回每段命中数（用于评论 rewritten 标记）。 */
export function aggregateRefs(
	jobs: readonly RefJob[],
	sourceProject: string,
	detailLimit = 50
): { section: RefsSection; perJob: number[]; texts: string[] } {
	const section: RefsSection = {
		sourceProject,
		mapping: [],
		rewritten: 0,
		qualified: 0,
		unresolved: 0,
		occurrences: 0,
		ambiguous: 0,
		typedQualified: 0,
		details: [],
		detailsTruncated: false,
	};
	const mapping = new Map<number, number | null>();
	const perJob: number[] = [];
	// 改写后的全文：apply 直接消费它（同一次改写既是计数来源也是落盘文本，避免二次判据）。
	const texts: string[] = [];
	for (const job of jobs) {
		const remaining = Math.max(1, detailLimit - section.details.length);
		const { text, report } = rewriteIssueRefs(job.text, {
			sourceProject: job.sourceProject,
			mappings: job.mappings,
			detailLimit: remaining,
		});
		section.rewritten += report.rewritten;
		section.qualified += report.qualified;
		section.unresolved += report.unresolved;
		section.occurrences += report.occurrences;
		section.ambiguous += report.ambiguous;
		section.typedQualified += report.typedQualified;
		texts.push(text);
		section.details.push(...report.details);
		perJob.push(report.occurrences);
		for (const m of job.mappings) if (!mapping.has(m.from)) mapping.set(m.from, m.to);
	}
	section.mapping = [...mapping.entries()]
		.sort(([a], [b]) => a - b)
		.map(([from, to]) => ({ from, to }));
	section.detailsTruncated = section.details.length < section.occurrences;
	return { section, perJob, texts };
}

interface CommentRow {
	id: number;
	userId?: number | null;
	date?: string | null;
	revisionCount?: number;
	content?: string;
}

export function buildCommentsSection(
	comments: readonly CommentRow[],
	opts: {
		selected: readonly number[] | null;
		adminLikely: boolean;
		rewrittenById?: ReadonlyMap<number, boolean>;
		missingIds?: readonly number[];
	}
): CommentsSection {
	const rows =
		opts.selected === null
			? [...comments]
			: comments.filter((c) => opts.selected?.includes(c.id) === true);
	const items: CommentItem[] = rows.slice(0, COMMENT_ITEMS_CAP).map((c) => ({
		id: c.id,
		userId: c.userId ?? null,
		date: c.date ?? null,
		revisionCount: c.revisionCount ?? 0,
		edited: (c.revisionCount ?? 0) > 0,
		rewritten: opts.rewrittenById?.get(c.id) === true,
	}));
	return {
		applicable: true,
		total: rows.length,
		selected: opts.selected === null ? null : [...opts.selected],
		ordered: "(date,id) asc",
		authorPreservation: opts.adminLikely ? "admin-expected" : "degraded-to-self",
		timePreservation: "text-first-line",
		items,
		itemsTruncated: items.length < rows.length,
		missingIds: opts.missingIds === undefined ? [] : [...opts.missingIds],
	};
}

export function buildAttachmentsSection(
	list: {
		total: number;
		attachments: Array<{ name: string; url: string; referencedBy: string[] }>;
		invalidRefs: Array<{ ref: string; reason: string; source: string }>;
	} | null,
	opts: { included: boolean; error: string | null; keep?: (referencedBy: string[]) => boolean }
): AttachmentsSection {
	if (!opts.included) {
		return {
			included: false,
			total: 0,
			items: [],
			invalidRefs: [],
			error: null,
			note: "includeAttachments=false ⇒ apply 不重传附件（正文里的源 URL 会保留）",
		};
	}
	if (list === null) {
		return {
			included: true,
			total: null,
			items: [],
			invalidRefs: [],
			error: opts.error,
			note: "附件清单不可读（见 error）；dry-run 不猜数量",
		};
	}
	const items = list.attachments
		.filter((a) => (opts.keep === undefined ? true : opts.keep(a.referencedBy)))
		.map((a) => ({ name: a.name, url: a.url, referencedBy: [...a.referencedBy] }));
	return {
		included: true,
		total: items.length,
		items,
		invalidRefs: list.invalidRefs,
		error: null,
		note: "服务端无列举端点 ⇒ 清单只覆盖 markdown 引用（coverage=markdown-referenced）",
	};
}

/** 幂等只读预检：在目标项目里按 marker 前缀搜 Description；只读，不建单。 */
export async function precheckIdempotency(
	cli: OneDevClient,
	target: TargetProjectBrief,
	marker: MigrationMarker
): Promise<IdempotencyItem> {
	const needle = `pi-onedev:migrated-from:${marker.project}#${String(marker.number)}:`;
	const query = `"Project" is ${qv(target.path)} and "Description" contains ${qv(needle)}`;
	const base: IdempotencyItem = {
		ref: `${marker.project}#${String(marker.number)}`,
		marker: marker.raw,
		checked: false,
		query,
		error: null,
		hits: [],
		action: "unknown",
	};
	try {
		const rows = await cli.getPaged<Issue>("/issues", { query }, 20);
		const hits: IdempotencyItem["hits"] = [];
		let conflict = false;
		for (const row of rows) {
			let description = row.description ?? null;
			if (description === null) {
				const detail = await cli.get<{ description?: string | null }>(`/issues/${String(row.id)}`);
				description = detail.description ?? null;
			}
			const matches = findMigrationMarkers(description ?? "").filter(
				(m) => m.project === marker.project && m.number === marker.number
			);
			if (matches.length === 0) continue;
			if (!matches.some((m) => m.sha8 === marker.sha8)) conflict = true;
			for (const m of matches) {
				hits.push({
					ref: `${target.path}#${String(row.number)}`,
					number: row.number,
					sha8: m.sha8,
				});
			}
		}
		return {
			...base,
			checked: true,
			hits,
			action: hits.length === 0 ? "create" : conflict ? "conflict" : "reuse",
		};
	} catch (err) {
		return {
			...base,
			checked: false,
			action: "unknown",
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
