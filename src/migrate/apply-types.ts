/**
 * apply 的公共类型（pi-onedev#195 / 194b）。报告形状是工具契约的一部分。
 *
 * 拆成独立文件只为打破循环：`apply.ts`（入口）→ `apply-issue.ts` / `comments/move.ts`，
 * 三者都引用这里的类型；类型放在入口里会让入口与实现互相 import（dpdm 会判环）。
 */
import type { RefsSection } from "./plan-types.js";

/** 一条附件复制的失败（#189 §5：单条失败不中断，保留源 URL）。 */
interface AttachmentCopyFailure {
	name: string;
	url: string;
	stage: "list" | "download" | "upload";
	error: string;
}

export interface AttachmentUrlMapping {
	name: string;
	/** 源 URL（站点相对路径，无 query）。 */
	oldUrl: string;
	/** 目标 URL（服务端返回的相对 URL）。 */
	newUrl: string;
}

/** 附件复制结果（issue scope 与 comment scope 共用）。 */
export interface AttachmentCopyResult {
	included: boolean;
	/** 清单里被本次迁移选中的条数。 */
	requested: number;
	copied: number;
	failed: number;
	failures: AttachmentCopyFailure[];
	urlMap: AttachmentUrlMapping[];
	/** 清单本身是否读到了（服务端无列举端点，只覆盖 markdown 引用）。 */
	listed: boolean;
}

export type ApplyStepName =
	| "snapshot"
	| "idempotency"
	| "create"
	| "attachments"
	| "refs"
	| "comments"
	| "links"
	| "state"
	| "provenance"
	| "relocate";

export interface ApplyStep {
	step: ApplyStepName;
	status: "done" | "skipped" | "failed";
	/** 人可读的一句话（失败/跳过必须点名原因）。 */
	detail: string | null;
}

/** 迭代排期结果（评审 P1-1：源排期的四个象限必须能分开数）。 */
export interface IterationOutcome {
	/** 源单上的迭代 id（按服务端顺序）。 */
	source: number[];
	/** 实际写入目标单的迭代 id。 */
	applied: number[];
	/** 不在目标项目自/祖先层级内（跨 fork root）⇒ 不写，只报告。 */
	outOfScope: number[];
	/** 排期请求失败原因（非致命：工单已建成，只降级）。 */
	error: string | null;
}

/** 预估工时结果（评审 P1-1）。 */
export interface EstimatedTimeOutcome {
	/** 源 ownEstimatedTime（分钟）；null = 不可读/未设置。 */
	minutes: number | null;
	status: "applied" | "skipped" | "failed";
	detail: string | null;
}

export interface AppliedIssue {
	sourceRef: string;
	/** 目标引用（`dst/proj#601`）。 */
	ref: string;
	number: number;
	id: number;
	/** marker 命中复用（不是新建）。 */
	reused: boolean;
	comments: { posted: number; skipped: number; total: number };
	fields: { applied: string[]; skipped: string[] };
	/** 迭代排期（零损失项，评审 P1-1）。 */
	iterations: IterationOutcome;
	/** 预估工时（零损失项，评审 P1-1）。 */
	estimatedTime: EstimatedTimeOutcome;
	state: {
		from: string;
		to: string;
		status: "applied" | "noop" | "skipped";
		detail: string | null;
	};
	description: { written: boolean };
}

export interface RelocatedSource {
	ref: string;
	closed: boolean;
	pointerCommentId: number | null;
	detail: string | null;
}

export interface LinkFailure {
	peer: string | null;
	specId: number;
	error: string;
}

export interface ApplyIssueResult {
	scope: "issue";
	mode: "copy" | "relocate";
	dryRun: false;
	/** partial = 迁移完成但有非致命失败（附件/链接/状态跳过），全部在 warnings 里点名。 */
	status: "ok" | "partial";
	target: { id: number; path: string };
	/** confirm 必须与它精确相等（解析后的目标项目路径，不是调用方原文）。 */
	confirmTarget: string;
	issues: AppliedIssue[];
	attachments: AttachmentCopyResult;
	links: {
		posted: number;
		failed: number;
		/** 未建边的边数：自环 + 目标单上已存在的等价边（幂等重跑）。 */
		skipped: number;
		/** 其中因目标单已有同 (source,target,specId) 等价边而跳过的条数（评审 P2-1）。 */
		existingSkipped: number;
		/** 是否读到了目标单的既有链接（读不到 ⇒ 无法去重，只能照旧建边并告警）。 */
		dedupeChecked: boolean;
		failures: LinkFailure[];
	};
	refs: RefsSection;
	relocate: { sources: RelocatedSource[] } | null;
	steps: ApplyStep[];
	warnings: string[];
	/** 本次迁移的幂等 marker（首张源单的；续跑按它搜索）。 */
	marker: string;
}

export interface MovedComment {
	sourceId: number;
	/** 本次新建的目标评论 id；续跑补删（marker 命中未重发）时无新 id ⇒ null。 */
	targetId: number | null;
	deleted: boolean;
	tombstoneId: number | null;
}

export interface MoveCommentsResult {
	scope: "comment";
	dryRun: false;
	status: "ok" | "partial";
	source: string;
	target: string;
	posted: number;
	skipped: number;
	comments: MovedComment[];
	attachments: AttachmentCopyResult;
	refs: RefsSection;
	hardDelete: {
		requested: boolean;
		/** 是否真的执行了硬删（无可删条目 ⇒ false，绝不假装已删）。 */
		performed: boolean;
	};
	steps: ApplyStep[];
	warnings: string[];
}

export type ApplyResult = ApplyIssueResult | MoveCommentsResult;

/**
 * 半迁移信封的**机器可读**载荷（挂在 OneDevError.details 上，进程内可见）。
 * 判据：任何失败都必须能点名"已完成 / 失败 / 未开始"三段，续跑按 marker。
 */
export interface PartialEnvelope {
	code: "PARTIAL_APPLY";
	failedStep: ApplyStepName;
	completedSteps: ApplyStepName[];
	pendingSteps: ApplyStepName[];
	resume: { marker: string | null; targetRef: string | null };
}
