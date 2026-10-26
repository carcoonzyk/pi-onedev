/**
 * Issue **状态流转** 面：`transitionIssue` / `closeIssue`（批量聚合）/ `reopenIssue`（pi-onedev#45 从 `src/issues.ts` 拆出）。
 *
 * REST：POST /issues/{id}/state-transitions {state,fields,comment}；
 * Map Guard（地图判据：`Type` 含 `map`；防误关）在 ./closeIssue 内接线，实现在 ../map-guard.ts。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import type { ErrorCode } from "../client.js";
import { DEFAULT_CLOSED_STATES, DEFAULT_REOPEN_STATE } from "../config.js";
import { batchItemError, classifyErrorCode } from "../errors.js";
import { guardWayfinderMaps } from "../map-guard.js";
import type { OpBrief } from "../types.js";
import {
	extractPromptFields,
	isPromptFieldRejection,
	promptFieldsHintText,
} from "./prompt-fields.js";
import { issueOpBrief } from "./read.js";
import { resolveIssue } from "./ref.js";

export interface TransitionResult extends Partial<OpBrief> {
	number: number;
	fromState?: string;
	toState: string;
	/** #6 idempotency: true when the target state was ALREADY current — no POST was sent, comment ignored. */
	noop?: boolean;
	/** Present when the ref was resolved via the global-internal-id fallback (#4). */
	resolvedBy?: string;
}

/** Case-insensitive state comparison for #6 idempotency detection. */
function sameState(a?: string | null, b?: string | null): boolean {
	return (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
}

/**
 * Stock issue state names (GlobalIssueSetting.java StateSpec defaults;
 * Open/Closed live-verified in pi-onedev#7, Released/Discarded per upstream
 * defaults — wayfinder vNext decision). Instances may customize freely: these
 * are HINT CANDIDATES only, never implicit transition targets (config drives
 * targets via closedStates/reopenState).
 */
export const STOCK_ISSUE_STATES = ["Open", "Closed", "Released", "Discarded"] as const;

/** Dedupe candidate state names (case-insensitive), stock names first, order-stable (vNext D.5). */
export function stateCandidateNames(extra: readonly string[] = []): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const s of [...STOCK_ISSUE_STATES, ...extra]) {
		if (typeof s !== "string" || s.trim().length === 0) continue;
		const key = s.trim().toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(s.trim());
	}
	return out;
}

/**
 * vNext D.5: custom-state rejection hint upgraded to list the candidate state
 * names (stock 四态 + config closedStates/reopenState) so agents can retry with
 * a valid target without admin access to the instance UI.
 */
export function customStateHintText(candidates: readonly string[]): string {
	const names = candidates.length > 0 ? candidates.join("、") : "<未知>";
	return `提示：close/reopen 目标态按 stock 工作流为 Closed/Open；实例可能自定义状态名（OneDev REST 无非 admin 的状态名查询端点：SettingResource GET /settings/issue 需管理员权限）。候选状态名（stock 四态 + 配置 closedStates/reopenState）：${names}`;
}

function isCustomStateRejection(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.includes("No applicable manual transition spec") || msg.includes("HTTP 406");
}

/**
 * #69：`fields` 入参的形状校验（在任何 HTTP 之前）。
 *
 * 只接受**平凡对象**：数组 / null / 字符串都不是字段集，静默当作 `{}` 会让调用方以为
 * 字段已写入（而服务端照样拒绝或写错字段）。
 */
function normalizeTransitionFields(
	fields: Record<string, unknown> | undefined
): Record<string, unknown> {
	if (fields === undefined) return {};
	if (fields === null || typeof fields !== "object" || Array.isArray(fields))
		throw new OneDevError(
			`fields 必须是对象（字段名 → 值），实际 ${Array.isArray(fields) ? "array" : typeof fields}（未发出任何请求）`,
			undefined,
			true,
			{
				code: "VALIDATION",
				hint: '形如 fields:{"Resolution":"Fixed"}；工作流 promptFields 要求的字段名/取值以实例配置为准',
			}
		);
	return fields;
}

export async function transitionIssue(
	cli: OneDevClient,
	ref: string,
	toState: string,
	comment?: string,
	defaultProject?: string,
	stateCandidates?: readonly string[],
	/** #69：状态流转的字段写入（promptFields 强约束靠它过关）。形状校验在发请求之前。 */
	fields?: Record<string, unknown>
): Promise<TransitionResult> {
	const fieldValues = normalizeTransitionFields(fields);
	const wire = await resolveIssue(cli, ref, defaultProject);
	// #6 idempotent no-op: target state already current -> skip the POST entirely.
	// Live probe (pi-onedev#7, 2025): OneDev answers redundant transitions with
	// HTTP 200 + empty body, so the no-op must be detected CLIENT-side to be
	// observable. The comment is deliberately NOT delivered (nothing changed).
	if (sameState(wire.state, toState)) {
		const brief = await issueOpBrief(cli, wire);
		return {
			number: wire.number,
			fromState: wire.state,
			toState,
			noop: true,
			ref: brief.ref,
			id: brief.id,
			state: brief.state,
			title: brief.title,
			urlHint: brief.urlHint,
			webUrl: brief.webUrl,
			oneLiner: brief.oneLiner,
			...(wire.resolvedBy ? { resolvedBy: wire.resolvedBy } : {}),
		};
	}
	try {
		await cli.post(`/issues/${wire.id}/state-transitions`, {
			state: toState,
			fields: fieldValues,
			...(comment ? { comment } : {}),
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		const status = err instanceof OneDevError ? err.status : undefined;
		// #69：promptFields 缺失先认 —— 它既可能是 400 也可能是 406，若让下面那条
		// "自定义状态名"分支抢答，会把"缺字段"误报成"状态名不存在"（方向性误诊）。
		if (isPromptFieldRejection(msg)) {
			const missing = extractPromptFields(msg);
			throw new OneDevError(`${msg} ${promptFieldsHintText(missing)}`, status, true, {
				code: "STATE_TRANSITION",
				hint:
					missing.length > 0
						? `请在 onedev_issue 的 fields 参数里补齐：${missing.join("、")}（工作流 promptFields 强约束）`
						: "服务端未给出具体字段名：请查实例对该流转配置的 promptFields，并用 fields 参数补齐",
			});
		}
		if (isCustomStateRejection(err)) {
			const status = err instanceof OneDevError ? err.status : undefined;
			const candidates = stateCandidateNames(stateCandidates);
			const msg = err instanceof Error ? err.message : String(err);
			throw new OneDevError(`${msg} ${customStateHintText(candidates)}`, status, true, {
				code: "STATE_TRANSITION",
				hint: `目标态「${toState}」被服务端拒绝(406)：不是本实例的有效状态名。候选状态名：${candidates.join("、")}`,
			});
		}
		throw err;
	}
	// #5 unified brief: state/title reflect the issue AFTER the transition.
	const brief = await issueOpBrief(cli, { ...wire, state: toState }, { fromState: wire.state });
	return {
		number: wire.number,
		fromState: wire.state,
		toState,
		ref: brief.ref,
		id: brief.id,
		state: toState,
		title: brief.title,
		urlHint: brief.urlHint,
		webUrl: brief.webUrl,
		oneLiner: brief.oneLiner,
		...(wire.resolvedBy ? { resolvedBy: wire.resolvedBy } : {}),
	};
}

export interface CloseOptions {
	/** Transition comment delivered on real transitions (not on idempotent no-ops). */
	comment?: string;
	/** #69：状态流转的字段写入（promptFields 强约束）。批量 close 时同一份字段应用到每个 ref。 */
	fields?: Record<string, unknown>;
	defaultProject?: string;
	/** vNext C: terminal states from config; target = closedStates[0]. Default ["Closed"]. */
	closedStates?: string[];
	/** Full candidate list for the 406 hint; derived from closedStates when omitted. */
	stateCandidates?: readonly string[];
	/** Map Guard: allow closing wayfinder maps without auto-reopening. Default false. */
	closeMap?: boolean;
	/** Map Guard: target state for reopening maps. Default "Open". */
	reopenState?: string;
}

/** vNext D.2: failure element of the close aggregate — {ref, code?, message} 傻瓜化. */
export interface BatchTransitionFailure {
	ref: string;
	/** Stable machine-readable classification (parity with the tool error envelope). */
	code?: ErrorCode;
	message: string;
}

export type CloseBatchResultItem = TransitionResult | BatchTransitionFailure;

export interface CloseBatchResult {
	total: number;
	succeeded: number;
	failed: number;
	results: CloseBatchResultItem[];
	/** Map Guard: hint describing revived wayfinder maps if any were auto-reopened. */
	hint?: string;
}

/** Type guard distinguishing failure elements inside close results[]. */
export function isBatchTransitionFailure(r: CloseBatchResultItem): r is BatchTransitionFailure {
	return typeof (r as BatchTransitionFailure).message === "string";
}

/**
 * vNext D.2: close is BATCH and BREAKING — refs:string[] in, foolproof
 * aggregate {total,succeeded,failed,results} out. Success elements are the
 * standard op briefs (TransitionResult incl. noop:true idempotent hits, which
 * count as succeeded); failure elements are {ref, code?, message}. A partial
 * failure NEVER aborts the remaining refs.
 */
export async function closeIssue(
	cli: OneDevClient,
	refs: string[],
	opts: CloseOptions = {}
): Promise<CloseBatchResult> {
	if (!Array.isArray(refs) || refs.length === 0)
		throw new OneDevError(
			'close 需要 refs:string[]（批量破坏式签名）；单个引用也请传 refs:["path#number"]'
		);
	const closedStates = opts.closedStates?.length ? opts.closedStates : DEFAULT_CLOSED_STATES;
	const targetState = closedStates[0];
	const candidates = opts.stateCandidates ?? stateCandidateNames(closedStates);
	const results: CloseBatchResultItem[] = [];
	for (const ref of refs) {
		try {
			results.push(
				await transitionIssue(
					cli,
					ref,
					targetState,
					opts.comment,
					opts.defaultProject,
					candidates,
					opts.fields
				)
			);
		} catch (err) {
			results.push({ ref, code: classifyErrorCode(err), message: batchItemError(err) });
		}
	}

	const closedIssues = results.filter(
		(r): r is TransitionResult & { id: number } =>
			!isBatchTransitionFailure(r) && typeof (r as TransitionResult).id === "number"
	);

	let hint: string | undefined;
	if (closedIssues.length > 0 && !opts.closeMap) {
		try {
			const guard = await guardWayfinderMaps(cli, closedIssues, refs, {
				closeMap: opts.closeMap,
				reopenState: opts.reopenState,
				closedStates,
				defaultProject: opts.defaultProject,
			});
			if (guard.hint) {
				hint = guard.hint;
			}
		} catch {
			// Map Guard degradation: failures in guard check must never break the core close operation
		}
	}

	return {
		total: refs.length,
		succeeded: results.filter((r) => !isBatchTransitionFailure(r)).length,
		failed: results.filter((r) => isBatchTransitionFailure(r)).length,
		results,
		...(hint ? { hint } : {}),
	};
}

export interface ReopenOptions {
	/** vNext C: target state from config. Default "Open". */
	reopenState?: string;
	/** Full candidate list for the 406 hint. */
	stateCandidates?: readonly string[];
	/** #69：状态流转的字段写入（promptFields 强约束）。 */
	fields?: Record<string, unknown>;
}

/**
 * vNext D.3: thin shell over transitionIssue targeting the configured
 * reopenState（默认 "Open"）. Singular signature + idempotent noop kept.
 */
export function reopenIssue(
	cli: OneDevClient,
	ref: string,
	comment?: string,
	defaultProject?: string,
	opts: ReopenOptions = {}
): Promise<TransitionResult> {
	return transitionIssue(
		cli,
		ref,
		opts.reopenState ?? DEFAULT_REOPEN_STATE,
		comment,
		defaultProject,
		opts.stateCandidates,
		opts.fields
	);
}
