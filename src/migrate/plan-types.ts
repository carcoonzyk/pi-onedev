/** 迁移 dry-run 的公共类型（pi-onedev#196）。报告形状是工具契约的一部分。 */
import type { RefDetail, RefMapping } from "./refs.js";

type MigrateScope = "issue" | "comment";
type MigrateMode = "copy" | "relocate";

export interface MigrateRequest {
	scope: MigrateScope;
	mode: MigrateMode;
	refs: string[];
	targetProject?: string;
	project?: string;
	commentIds?: number[];
	targetRef?: string;
	deleteSource: boolean;
	/** comment scope：deleteSource:true 时是否先写墓碑评论（默认 false，不写）。 */
	tombstone: boolean;
	dryRun: boolean;
	includeAttachments: boolean;
	confirm?: string;
}

export interface TargetProjectBrief {
	id: number;
	path: string;
}
export interface SourceBrief {
	ref: string;
	number: number;
	id: number;
	project: string;
	title: string;
	state: string;
}
export interface FieldGap {
	field: string;
	value?: unknown;
	reason: string;
}
export interface FieldsSection {
	applicable: boolean;
	source: Array<{ name: string; value: unknown }>;
	targetFields: string[] | null;
	preserved: string[];
	missingSpecs: FieldGap[];
	missingValues: FieldGap[];
	choicesSource: string | null;
}
export interface StatesSection {
	applicable: boolean;
	source: string | null;
	targetStates: string[] | null;
	preserved: boolean | null;
	missingSpecs: FieldGap[];
}
export interface LinkItem {
	specId: number;
	direction: "incoming" | "outgoing" | null;
	peerId: number;
}
export interface LinksSection {
	applicable: boolean;
	total: number;
	items: LinkItem[];
	targetLinkNames: string[] | null;
	verified: boolean;
	missingSpecs: FieldGap[];
	note: string;
}
export interface CommentItem {
	id: number;
	userId: number | null;
	date: string | null;
	revisionCount: number;
	edited: boolean;
	rewritten: boolean;
}
export interface CommentsSection {
	applicable: boolean;
	total: number;
	selected: number[] | null;
	ordered: "(date,id) asc";
	authorPreservation: "admin-expected" | "degraded-to-self" | "n/a";
	timePreservation: "text-first-line";
	items: CommentItem[];
	itemsTruncated: boolean;
	missingIds: number[];
}
interface AttachmentItem {
	name: string;
	url: string;
	referencedBy: string[];
}
export interface AttachmentsSection {
	included: boolean;
	total: number | null;
	items: AttachmentItem[];
	invalidRefs: Array<{ ref: string; reason: string; source: string }>;
	error: string | null;
	note: string;
}
export interface Degradation {
	kind: string;
	detail: string;
}

/** 一条源迭代在目标项目里的可搬迁性（评审 P1-1）。 */
export interface IterationPlanItem {
	id: number;
	name: string;
	/** 迭代所属项目路径；null = 迭代 wire 未带 project（无法预判，交给服务端裁决）。 */
	projectPath: string | null;
	/** true = 迭代项目是目标项目的自/祖先（同 fork root）；null = 无法判定。 */
	targetCompatible: boolean | null;
}

/** 排期 / 预估工时计划分节（#189 §2 零损失清单里的两项；之前被静默漏掉）。 */
export interface SchedulingSection {
	iterations: {
		applicable: boolean;
		total: number;
		/** 可在目标项目排期的条数；null = 有无法判定的条目。 */
		preserved: number | null;
		items: IterationPlanItem[];
		error: string | null;
		note: string;
	};
	estimatedTime: {
		applicable: boolean;
		/** 源 ownEstimatedTime（分钟）；null = 未设置或不可读。 */
		minutes: number | null;
		/** wire 是否暴露 ownEstimatedTime（time tracking 可见性）。 */
		visible: boolean;
		note: string;
	};
}
export interface Blocker {
	kind: string;
	detail: string;
}
export interface IdempotencyItem {
	ref: string;
	marker: string;
	checked: boolean;
	query: string | null;
	/** 预检失败原因（评审 W-2：降级必须把病因透出来，否则 194b 只能看到 "unknown"）。 */
	error: string | null;
	hits: Array<{ ref: string; number: number; sha8: string }>;
	action: "create" | "reuse" | "conflict" | "unknown";
}
export interface IdempotencySection extends IdempotencyItem {
	items: IdempotencyItem[];
}
export interface RefsSection {
	sourceProject: string;
	mapping: RefMapping[];
	rewritten: number;
	qualified: number;
	unresolved: number;
	occurrences: number;
	/** 形似 hex 颜色的条数（改写照做 ⇒ 仍计入 qualified/unresolved）。 */
	ambiguous: number;
	/** 类型化非 issue 引用（build/workspace/pr/pull request）**已限定**的条数（评审 P2-1）。 */
	typedQualified: number;
	details: RefDetail[];
	detailsTruncated: boolean;
}
export interface MigrateReport {
	scope: MigrateScope;
	mode: MigrateMode;
	dryRun: true;
	includeAttachments: boolean;
	target: TargetProjectBrief | null;
	targetIssue: SourceBrief | null;
	sources: SourceBrief[];
	plan: {
		fields: FieldsSection;
		states: StatesSection;
		links: LinksSection;
		comments: CommentsSection;
		attachments: AttachmentsSection;
		refs: RefsSection;
		/** 迭代排期 / 预估工时（评审 P1-1：零损失清单里的这两项不得静默消失）。 */
		scheduling: SchedulingSection;
		/** 目标正文尾部将追加的 provenance 块（issue scope；含幂等 marker）。 */
		provenance: string;
		degradations: Degradation[];
		blockers: Blocker[];
	};
	idempotency: IdempotencySection;
	writes: { dryRun: true; performed: 0; planned: string[] };
}
