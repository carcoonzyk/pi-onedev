/**
 * Issue **建档** 面：`createIssue` / `createIssuesBatch`（pi-onedev#45 从 `src/issues.ts` 拆出）。
 *
 * REST：POST /issues {projectId,title,description?,fields?} -> new id（全局 internal id）；
 * 随后 GET /issues/{id} 做一次 best-effort 富化，见 createIssue 的 doc。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import { batchItemError, translateError } from "../errors.js";
import { analyzeAndFix, combineHygiene } from "../text-hygiene.js";
import type { Issue, OpBrief } from "../types.js";
import { assertConfidentialFlag, setConfidentialById } from "./confidential.js";
import { type FieldValues, fieldWriteFailure } from "./field-errors.js";
import { assertFieldsShape } from "./field-shape.js";
import { verifyCreatedFields } from "./fields.js";
import { issueOpBrief } from "./read.js";

/**
 * Create an issue. Title AND description pass through text-hygiene first:
 * literal escapes are auto-fixed, mojibake suspects only warned about
 * (notices ride back as `hygiene`, omitted when clean).
 *
 * #5 unified brief: after the POST succeeds we fetch the created issue once
 * (best effort) so the response carries ref/number/state/title/urlHint/webUrl/
 * oneLiner — callers chain update/close/comment with zero follow-up lookups.
 * Legacy `{ id, hygiene? }` fields are preserved; if the post-create fetch
 * fails the legacy shape is returned as-is (the issue IS created).
 */
export interface CreateIssueResult extends Partial<OpBrief> {
	id: number;
	hygiene?: string[];
	/** #66: **回读**后的实际密级（只有请求了 `confidential` 时才带）。 */
	confidential?: boolean;
	/** #66: 置密没成功时的显式告警 —— 工程事实是"工单已创建"，绝不静默吞掉密级失败。 */
	confidentialWarning?: string;
	/** #61: **回读**到的实际字段值（只有请求了 `fields` 时才带）。 */
	fields?: Record<string, unknown>;
	/** #61: 建档成功但字段回读不一致/失败时的显式告警（工单已创建是既成事实）。 */
	fieldsWarning?: string;
}

export async function createIssue(
	cli: OneDevClient,
	params: {
		projectId: number;
		title: string;
		description?: string;
		confidential?: boolean;
		/** #61: 自定义字段（键 = display name，多值用数组）—— 透传 `POST /issues` 的 `fields` 键。 */
		fields?: FieldValues;
	}
): Promise<CreateIssueResult> {
	// #66: 形状校验前置（在创建**之前**）——不允许"先建出一张票，再因为参数错失败"。
	if (params.confidential !== undefined) assertConfidentialFlag(params.confidential);
	// #61 同理：空对象 / null / 非法值类型都在建单之前拦（零 HTTP）。
	if (params.fields !== undefined) assertFieldsShape(params.fields);
	let id: number;
	let hygiene: string[] | undefined;
	try {
		const titleH = analyzeAndFix(params.title);
		const descH = params.description !== undefined ? analyzeAndFix(params.description) : null;
		const body: Record<string, unknown> = {
			projectId: params.projectId,
			title: titleH.fixed,
		};
		if (descH !== null && descH.fixed.length > 0) body.description = descH.fixed;
		// #61: 服务端在建单**之前**就用 FieldUtils.getFieldValues 校验，非法即整张票不建。
		if (params.fields !== undefined) body.fields = params.fields;
		const created = await cli.post("/issues", body);
		id = Number(created);
		hygiene = combineHygiene(titleH.notices, descH?.notices);
	} catch (err) {
		// #61: 字段类拒绝 ⇒ 结构化信封（点名字段 + 列可选值）；其余原因走通用翻译。
		if (params.fields !== undefined) throw await fieldWriteFailure(cli, params.fields, err);
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
	let base: CreateIssueResult;
	try {
		const wire = await cli.get<Issue>(`/issues/${id}`);
		if (!wire || typeof (wire as Issue).number !== "number") base = { id, hygiene };
		else {
			const brief = await issueOpBrief(cli, wire as Issue);
			base = { ...brief, id, hygiene };
		}
	} catch {
		// Post-create enrichment is best effort: the create itself succeeded.
		base = { id, hygiene };
	}

	// #61: 建单已成功 ⇒ 字段回读只能"核验 + 告警"，不能让调用方以为建单失败。
	if (params.fields !== undefined) {
		const outcome = await verifyCreatedFields(cli, id, params.fields);
		base = {
			...base,
			...(outcome.fields !== undefined ? { fields: outcome.fields } : {}),
			...(outcome.fieldsWarning !== undefined ? { fieldsWarning: outcome.fieldsWarning } : {}),
		};
	}

	if (params.confidential === undefined) return base;
	// #66: 创建接口的 confidential 字段**未在本实例验证** ⇒ 不臆造，改走**已验证**的
	// POST /issues/{id}/confidential，并回读确认（毫秒级"先公开后置密"窗口在文档中登记）。
	try {
		const state = await setConfidentialById(cli, id, params.confidential);
		return { ...base, confidential: state.confidential };
	} catch (err) {
		return {
			...base,
			confidential: false,
			confidentialWarning: `工单已创建，但置密失败：${translateError(err)}`,
		};
	}
}

export interface BatchIssueInput {
	title: string;
	description?: string;
	project?: string;
}
export interface BatchIssueResult extends Partial<OpBrief> {
	ok: boolean;
	title: string;
	id?: number;
	project?: string;
	hygiene?: string[];
	error?: string;
}
/** #2 batch-compatible: create many issues sequentially with per-item error capture. */
export async function createIssuesBatch(
	cli: OneDevClient,
	defaultProject: string | undefined,
	inputs: BatchIssueInput[],
	resolveProject: (ref: string | number) => Promise<{ id: number; path: string }>
): Promise<{ total: number; succeeded: number; failed: number; results: BatchIssueResult[] }> {
	const results: BatchIssueResult[] = [];
	for (const it of inputs) {
		const projRef = it.project ?? defaultProject;
		if (!projRef) {
			results.push({
				ok: false,
				title: it.title,
				error: "缺少 project：batch 项需带 project 或在外层提供 project",
			});
			continue;
		}
		try {
			const proj = await resolveProject(projRef);
			const created = await createIssue(cli, {
				projectId: proj.id,
				title: it.title,
				description: it.description,
			});
			results.push({
				ok: true,
				title: it.title,
				id: created.id,
				project: proj.path,
				hygiene: created.hygiene,
				// #5 batch/single 同构：成功元素携带与单操作相同的 brief 字段。
				...(created.ref !== undefined
					? {
							ref: created.ref,
							number: created.number,
							state: created.state,
							urlHint: created.urlHint,
							webUrl: created.webUrl,
							oneLiner: created.oneLiner,
						}
					: {}),
			});
		} catch (err) {
			results.push({ ok: false, title: it.title, error: batchItemError(err) });
		}
	}
	return {
		total: inputs.length,
		succeeded: results.filter((r) => r.ok).length,
		failed: results.filter((r) => !r.ok).length,
		results,
	};
}
