/**
 * Issue **改档** 面：单条 update + 批量 batch update（pi-onedev#45 从 `src/issues.ts` 拆出）。
 *
 * REST：POST /issues/{id}/title | /description（raw scalar body）；
 * POST /issues/{id}/fields（工单字段，**整体替换**，见 ./fields.ts）；
 * POST /issues/{id}/state-transitions 在 ./transition.ts。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import { batchItemError, translateError } from "../errors.js";
import { SPEC_SUB_ISSUES, fetchIssueLinks } from "../map-guard.js";
import { analyzeAndFix, combineHygiene } from "../text-hygiene.js";
import type { Issue, OpBrief } from "../types.js";
import { assertConfidentialFlag, setConfidentialById } from "./confidential.js";
import {
	type DescriptionEdit,
	type EditDelta,
	assertDescriptionEditsShape,
	planDescriptionEdits,
} from "./description-edits.js";
import type { FieldValues } from "./field-errors.js";
import { assertFieldsShape } from "./field-shape.js";
import { writeIssueFields } from "./fields.js";
import { issueOpBrief } from "./read.js";
import { resolveIssue } from "./ref.js";
import { type TransitionResult, transitionIssue } from "./transition.js";
import {
	assertDescriptionModeSatisfiable,
	assertDescriptionSourcesExclusive,
} from "./update-guards.js";

export interface BatchUpdateInput {
	ref: string;
	title?: string;
	description?: string;
}
export interface BatchUpdateResult extends Partial<OpBrief> {
	ok: boolean;
	ref: string;
	updated?: string[];
	resolvedBy?: string;
	hygiene?: string[];
	/** #66: **回读**后的实际密级（`updated` 含 "confidential" 时才带）。 */
	confidential?: boolean;
	/** #42: 逐条锚点编辑的 diff 摘要（`updated` 含 "description" 且走 descriptionEdits 时才带）。 */
	descriptionDeltas?: EditDelta[];
	/** #61: `updated` 含 "fields" 时带回**回读**到的字段实际值。 */
	fields?: Record<string, unknown>;
	/** #156: `updated` 含 "state" 且目标态已是当前态 ⇒ 未发 POST、comment 未投递（幂等命中）。 */
	noop?: boolean;
	/** #156: 流转后回读校验（见 TransitionResult.stateVerified）。 */
	stateVerified?: boolean;
	/** #156: 回读到的真实状态（与 `state` 不一致时同时有 `stateWarning`）。 */
	readbackState?: string;
	/** #156: 流转后回读与目标不一致的告警（自动流转抢了方向盘）。 */
	stateWarning?: string;
	/**
	 * #156 追加（工单评论 6102）：本次 `targetState` 作用在**有子票的票**上时出现。
	 * 键只在命中时**存在**（无子票 ⇒ 键缺失，不是空字符串）——守卫断言键存在性。
	 */
	derivationWarning?: string;
	error?: string;
}
export async function updateIssuesBatch(
	cli: OneDevClient,
	inputs: BatchUpdateInput[],
	defaultProject?: string,
	opts: { descriptionMode?: "replace" | "append" } = {}
): Promise<{ total: number; succeeded: number; failed: number; results: BatchUpdateResult[] }> {
	const results: BatchUpdateResult[] = [];
	for (const it of inputs) {
		try {
			assertDescriptionModeSatisfiable({
				description: it.description,
				descriptionMode: opts.descriptionMode,
			});
			const wire = await resolveIssue(cli, it.ref, defaultProject);
			const changed: string[] = [];
			const hygieneLists: string[][] = [];
			if (it.title !== undefined) {
				hygieneLists.push(await updateIssueTitle(cli, wire.id, it.title));
				changed.push("title");
			}
			if (it.description !== undefined) {
				const payload = await resolveDescriptionPayload(
					cli,
					wire.id,
					it.description,
					opts.descriptionMode
				);
				hygieneLists.push(await updateIssueDescription(cli, wire.id, payload));
				changed.push("description");
			}
			if (changed.length === 0) throw new Error("batch update 项需提供 title 和/或 description");
			// #5 batch/single 同构：成功元素携带与单操作相同的 brief 字段（ref 保留调用方输入回显）。
			const brief = await issueOpBrief(cli, {
				...wire,
				...(it.title !== undefined ? { title: it.title } : {}),
			});
			results.push({
				ok: true,
				ref: it.ref,
				updated: changed,
				number: brief.number,
				id: brief.id,
				state: brief.state,
				title: brief.title,
				urlHint: brief.urlHint,
				webUrl: brief.webUrl,
				oneLiner: brief.oneLiner,
				...(wire.resolvedBy ? { resolvedBy: wire.resolvedBy } : {}),
				hygiene: combineHygiene(...hygieneLists),
			});
		} catch (err) {
			results.push({ ok: false, ref: it.ref, error: batchItemError(err) });
		}
	}
	return {
		total: inputs.length,
		succeeded: results.filter((r) => r.ok).length,
		failed: results.filter((r) => !r.ok).length,
		results,
	};
}

/** Update title; returns hygiene notices ([] when clean). Text sanitized pre-REST. */
export async function updateIssueTitle(
	cli: OneDevClient,
	internalId: number,
	title: string
): Promise<string[]> {
	const h = analyzeAndFix(title);
	await cli.post(`/issues/${internalId}/title`, h.fixed);
	return h.notices;
}

/** Update description; returns hygiene notices ([] when clean). Sanitized pre-REST. */
export async function updateIssueDescription(
	cli: OneDevClient,
	internalId: number,
	description: string
): Promise<string[]> {
	const h = analyzeAndFix(description);
	await cli.post(`/issues/${internalId}/description`, h.fixed);
	return h.notices;
}

/**
 * vNext D.4: description payload resolution for descriptionMode.
 * - "replace" (default): write the new description verbatim.
 * - "append": GET the CURRENTLY STORED description first and concatenate the
 *   new text after it (separated by a blank line).
 *
 * NOT ATOMIC: this is read-modify-write. A concurrent edit between the read
 * here and the POST below is silently lost — prefer replace when racing
 * writers are possible.
 */
async function resolveDescriptionPayload(
	cli: OneDevClient,
	internalId: number,
	description: string,
	mode?: "replace" | "append"
): Promise<string> {
	if (mode !== "append") return description;
	const fresh = await cli.get<Issue>(`/issues/${internalId}`);
	const current = typeof fresh.description === "string" ? fresh.description : "";
	return current.length > 0 ? `${current}\n\n${description}` : description;
}

export interface UpdateIssueInput {
	title?: string;
	description?: string;
	/**
	 * vNext D.4: "replace" (default) writes description verbatim; "append"
	 * concatenates after the CURRENT stored description (GET-modify-write).
	 * NOT atomic — see resolveDescriptionPayload.
	 */
	descriptionMode?: "replace" | "append";
	/** #66: 密级写入（`POST /issues/{id}/confidential`，写后回读校验）。 */
	confidential?: boolean;
	/**
	 * #42: **锚点外科编辑**原语。每条 `oldText` 必须在**同一份原始正文**里恰好命中一次，
	 * 0 次 / ≥2 次 / 区间重叠 ⇒ VALIDATION 且零写入（全或无）；与 `description` 互斥。
	 * 接线见 {@link applyDescriptionEdits}。
	 */
	descriptionEdits?: DescriptionEdit[];
	/**
	 * #61: 工单字段写入（`POST /issues/{id}/fields`，**整体替换**给定字段的值）。
	 * 与 title/description 走**不同端点**，写后回读逐字段校验。
	 */
	fields?: FieldValues;
	/**
	 * #156: 状态流转目标（**真名或 `states` 别名**）。解析（别名 → 真名）与 closed 守卫
	 * 都在工具层零 HTTP 跑完（`src/issues/state-target.ts`），这里只负责接线。
	 *
	 * 为何是 `targetState` 而不是 `state`：`list` 已经用 `state` 做状态**过滤**，同名不同义会误导。
	 */
	targetState?: string;
	/** #156: 随本次流转投递的留痕评论（无 `targetState` 时由工具层零 HTTP 拒绝）。 */
	comment?: string;
}

/** `updateIssue` 的上下文（工具层从 config 推导后传入；不在本模块读配置）。 */
export interface UpdateIssueOptions {
	/**
	 * 406 候选态（`stateCandidatesFrom(cfg)`：别名表取值 + closedStates + reopenState）。
	 * 不给 ⇒ transitionIssue 退回 stock-first 兑底（旧行为）。
	 */
	stateCandidates?: readonly string[];
}

/**
 * #42 写入路径：一次 GET → 全或无 splice → 一次 POST。
 *
 * 原始正文取 `GET /issues/{id}` 的 `description`（**唯一的正文真相源**，不拿列表页的
 * 投影当底稿）；splice 由 `planDescriptionEdits` 做（唯一性 + 重叠断言，失败即抛、
 * 此时一次 POST 都未发出）。写走 {@link updateIssueDescription}，与 `description`
 * 路径**同一条**写入通道——于是 content-type 面只有一处来源（`application/json`），
 * 不存在"#42 自己另开一条可能用 text/plain 的静默 200 通道"。
 */
async function applyDescriptionEdits(
	cli: OneDevClient,
	internalId: number,
	edits: DescriptionEdit[]
): Promise<{ hygiene: string[]; deltas: EditDelta[] }> {
	const fresh = await cli.get<Issue>(`/issues/${internalId}`);
	const original = typeof fresh?.description === "string" ? fresh.description : "";
	const plan = planDescriptionEdits(original, edits);
	const hygiene = await updateIssueDescription(cli, internalId, plan.description);
	return { hygiene, deltas: plan.deltas };
}

/**
 * #156 追加（工单评论 6102）：父票**派生告警**。
 *
 * 病史：实例的父子流转规则改成「父票状态完全由子票派生」（子票有 Open ⇒ 父票 Open；有
 * In Progress/In Review ⇒ 父票 In Progress；全部 Closed ⇒ 父票 In Review，见 `#158`）。于是对
 * **有子票的票**手工设 `targetState` 几乎注定被下一次派生覆盖——这个陷阱不能静默。
 *
 * 判定**复用** `map-guard.ts` 的既有原件（`SPEC_SUB_ISSUES` + `fetchIssueLinks`，不另写一份）：
 * 本票是 spec 1 边的 **source 侧** ⇔ 它是父票。方向性不能省：spec 1 边里本票作为 target 时
 * 它是**子票**，子票手工改状态正是“改子票”这条正当路径，绝不该告警。
 *
 * 降级：`fetchIssueLinks` 内部已把失败降级成 `[]`（提示不是守卫）——查不到就**不告警也不失败**，
 * 流转结果照常返回。
 *
 * 请求预算：只在本次调用带 `targetState` 时跑，故 +1 次 `GET /issues/{id}/links`；不带则 0。
 */
async function derivationWarningOf(
	cli: OneDevClient,
	internalId: number
): Promise<string | undefined> {
	const links = await fetchIssueLinks(cli, internalId);
	const isParent = links.some((l) => l?.specId === SPEC_SUB_ISSUES && l?.sourceId === internalId);
	if (!isParent) return undefined;
	return "本票有子票（Sub Issues）：实例的父子流转规则是「父票状态由子票派生」（子票有 Open ⇒ 父票 Open；有 In Progress/In Review ⇒ 父票 In Progress；全部 Closed ⇒ 父票 In Review）。本次手工设置的状态可能被覆盖：下次任一子票状态变化时会重新派生父票状态。要稳定改变父票状态，请改子票状态或调整实例工作流规则（pi-onedev#158）。";
}

/**
 * Single-issue update (#5 unified brief): applies title/description edits
 * (text-hygiene applied pre-REST) and returns the standard op brief on top of
 * the legacy `updated`/`hygiene` fields so callers can chain without re-query.
 */
export async function updateIssue(
	cli: OneDevClient,
	ref: string,
	input: UpdateIssueInput,
	defaultProject?: string,
	opts: UpdateIssueOptions = {}
): Promise<BatchUpdateResult> {
	try {
		// #92 前置校验（任何 REST 调用之前）：append 必须有新正文；#42 的
		// descriptionEdits 与 description/descriptionMode 互斥；#42 的 edits 形状
		// （空数组 / 空锚点 / oldText===newText）同样是「静默无操作」形态，故响亮失败。
		assertDescriptionModeSatisfiable(input);
		assertDescriptionSourcesExclusive(input);
		if (input.descriptionEdits !== undefined) assertDescriptionEditsShape(input.descriptionEdits);
		// #66 前置校验：密级必须是布尔（在解析/写入之前，零 HTTP）。
		if (input.confidential !== undefined) assertConfidentialFlag(input.confidential);
		// #61 前置校验：fields 形状（空对象 / null / 非法值类型）在建单之外也先拦，零 HTTP。
		if (input.fields !== undefined) assertFieldsShape(input.fields);
		const wire = await resolveIssue(cli, ref, defaultProject);
		const changed: string[] = [];
		const hygieneLists: string[][] = [];
		if (input.title !== undefined) {
			hygieneLists.push(await updateIssueTitle(cli, wire.id, input.title));
			changed.push("title");
		}
		if (input.description !== undefined) {
			const payload = await resolveDescriptionPayload(
				cli,
				wire.id,
				input.description,
				input.descriptionMode
			);
			hygieneLists.push(await updateIssueDescription(cli, wire.id, payload));
			changed.push("description");
		}
		let descriptionDeltas: EditDelta[] | undefined;
		if (input.descriptionEdits !== undefined) {
			const applied = await applyDescriptionEdits(cli, wire.id, input.descriptionEdits);
			hygieneLists.push(applied.hygiene);
			descriptionDeltas = applied.deltas;
			changed.push("description");
		}
		let confidential: boolean | undefined;
		if (input.confidential !== undefined) {
			// #66：密级写走已验证端点，并**回读**确认（写后回读不匹配 ⇒ 响亮失败）。
			confidential = (await setConfidentialById(cli, wire.id, input.confidential)).confidential;
			changed.push("confidential");
		}
		let writtenFields: Record<string, unknown> | undefined;
		if (input.fields !== undefined) {
			// #61：字段走独立端点（整体替换语义），并**回读**确认（静默丢弃 ⇒ 响亮失败）。
			writtenFields = (await writeIssueFields(cli, wire.id, input.fields)).fields;
			changed.push("fields");
		}
		// #156：状态流转放在**最后**——title/description/fields 的写入可能触发实例的自动流转规则
		// （推分支 → In Progress、开 PR → In Review），放前面等于自己先把方向盘让出去。
		// 幂等（目标态已是当前态 ⇒ 零 POST、comment 不写）与回读告警都在 `transitionIssue` 里实现
		// （单一实现，本模块不另写一份）。代价是它自己再 resolve 一次引用（多一次零写请求）。
		let transitioned: TransitionResult | undefined;
		if (input.targetState !== undefined) {
			transitioned = await transitionIssue(
				cli,
				ref,
				input.targetState,
				input.comment,
				defaultProject,
				opts.stateCandidates
			);
			changed.push("state");
		}
		// #156 追加：父票派生告警（仅本次带 targetState 才查一次子票；无子票 ⇒ 键不存在）。
		const derivationWarning =
			input.targetState !== undefined ? await derivationWarningOf(cli, wire.id) : undefined;
		if (changed.length === 0)
			throw new Error(
				"update 需提供 title / description / confidential / fields / targetState 中的至少一项"
			);
		const brief = await issueOpBrief(cli, {
			...wire,
			...(input.title !== undefined ? { title: input.title } : {}),
			...(transitioned !== undefined ? { state: transitioned.state } : {}),
		});
		return {
			ok: true,
			ref,
			updated: changed,
			...(confidential !== undefined ? { confidential } : {}),
			...(writtenFields !== undefined ? { fields: writtenFields } : {}),
			...(transitioned?.noop ? { noop: true } : {}),
			...(transitioned?.stateVerified !== undefined
				? { stateVerified: transitioned.stateVerified }
				: {}),
			...(transitioned?.readbackState ? { readbackState: transitioned.readbackState } : {}),
			...(transitioned?.stateWarning ? { stateWarning: transitioned.stateWarning } : {}),
			...(derivationWarning ? { derivationWarning } : {}),
			number: brief.number,
			id: brief.id,
			state: brief.state,
			title: brief.title,
			urlHint: brief.urlHint,
			webUrl: brief.webUrl,
			oneLiner: brief.oneLiner,
			...(wire.resolvedBy ? { resolvedBy: wire.resolvedBy } : {}),
			hygiene: combineHygiene(...hygieneLists),
			// #42: 逐条 edit 的 diff 摘要（锚点 / 行号 / 长度变化），供调用方零成本对账。
			...(descriptionDeltas !== undefined ? { descriptionDeltas } : {}),
		};
	} catch (err) {
		throw err instanceof OneDevError ? err : new OneDevError(translateError(err), undefined, true);
	}
}
