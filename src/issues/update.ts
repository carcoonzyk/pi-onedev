/**
 * Issue **改档** 面：单条 update + 批量 batch update（pi-onedev#45 从 `src/issues.ts` 拆出）。
 *
 * REST：POST /issues/{id}/title | /description（raw scalar body）；
 * POST /issues/{id}/fields（自定义字段，**整体替换**，见 ./fields.ts）；
 * POST /issues/{id}/state-transitions 在 ./transition.ts。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import { batchItemError, translateError } from "../errors.js";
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
	 * #61: 自定义字段写入（`POST /issues/{id}/fields`，**整体替换**给定字段的值）。
	 * 与 title/description 走**不同端点**，写后回读逐字段校验。
	 */
	fields?: FieldValues;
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
 * Single-issue update (#5 unified brief): applies title/description edits
 * (text-hygiene applied pre-REST) and returns the standard op brief on top of
 * the legacy `updated`/`hygiene` fields so callers can chain without re-query.
 */
export async function updateIssue(
	cli: OneDevClient,
	ref: string,
	input: UpdateIssueInput,
	defaultProject?: string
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
		if (changed.length === 0)
			throw new Error("update 需提供 title / description / confidential / fields 中的至少一项");
		const brief = await issueOpBrief(cli, {
			...wire,
			...(input.title !== undefined ? { title: input.title } : {}),
		});
		return {
			ok: true,
			ref,
			updated: changed,
			...(confidential !== undefined ? { confidential } : {}),
			...(writtenFields !== undefined ? { fields: writtenFields } : {}),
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
