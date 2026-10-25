/**
 * Issue **改档** 面：单条 update + 批量 batch update（pi-onedev#45 从 `src/issues.ts` 拆出）。
 *
 * REST：POST /issues/{id}/title | /description（raw scalar body）；
 * POST /issues/{id}/state-transitions 在 ./transition.ts。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import { batchItemError, translateError } from "../errors.js";
import { analyzeAndFix, combineHygiene } from "../text-hygiene.js";
import type { Issue, OpBrief } from "../types.js";
import { assertConfidentialFlag, setConfidentialById } from "./confidential.js";
import { issueOpBrief } from "./read.js";
import { resolveIssue } from "./ref.js";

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
	 * #42 的锚点外科编辑原语（**尚未实现**）。此字段当前**不可达**（工具面未暴露），
	 * 存在的唯一目的是把 #92 ⇄ #42 的互斥边界提前钉成可执行挂点：一旦 #42 落地，
	 * 它必须走 {@link assertDescriptionSourcesExclusive}，而不是与 `description` 静默择一。
	 */
	descriptionEdits?: unknown;
}

/**
 * #92 ⇄ #42 边界（互斥校验挂点）：`description`（整篇覆盖/追加）与
 * `descriptionEdits`（锚点外科编辑，另一个原语）**互斥**。
 *
 * 同传 ⇒ 立即 VALIDATION 报错（绝不静默择一，也绝不在发出写请求后再报错）；
 * 只给 `descriptionEdits` ⇒ 报「尚未实现」而不是静默无操作 —— 后者会让调用方
 * 以为改成功了（#42 记载的事故形态正是「以为改了」）。
 */
function assertDescriptionSourcesExclusive(input: {
	description?: string;
	descriptionEdits?: unknown;
}): void {
	if (input.descriptionEdits === undefined) return;
	if (input.description !== undefined) {
		throw new OneDevError(
			"description 与 descriptionEdits 互斥：整篇覆盖/追加 与 锚点外科编辑 不能在同一次 update 中同时提供（未发出任何写请求）",
			undefined,
			true,
			{
				code: "VALIDATION",
				hint: "二选一：整篇（replace/append）请只传 description；锚点编辑请只传 descriptionEdits（#42 落地后才可用）",
			}
		);
	}
	throw new OneDevError(
		"descriptionEdits 尚未实现（pi-onedev#42）：当前不支持锚点外科编辑（未发出任何写请求）",
		undefined,
		true,
		{
			code: "VALIDATION",
			hint: "暂用 description + descriptionMode=append 追加；整篇改写用 descriptionMode=replace",
		}
	);
}

/**
 * `descriptionMode=append` 必须带着新正文 —— 只 append 而无 `description` 是一个
 * **什么都不会发生**的请求；静默放过会让调用方误以为追加成功。故响亮报错
 * （VALIDATION），且校验发生在任何 REST 调用**之前**（正文逐字不变）。
 */
function assertDescriptionModeSatisfiable(input: {
	description?: string;
	descriptionMode?: "replace" | "append";
}): void {
	if (input.descriptionMode !== "append" || input.description !== undefined) return;
	throw new OneDevError(
		"descriptionMode=append 需要同时提供 description：只 append 而无新正文没有任何可写入的内容（未发出任何写请求）",
		undefined,
		true,
		{
			code: "VALIDATION",
			hint: "要改标题请只传 title（不要带 descriptionMode）；要保留旧正文再追加请传 description + descriptionMode=append",
		}
	);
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
		// descriptionEdits 与 description 互斥。两者都属「静默无操作」形态，故响亮失败。
		assertDescriptionModeSatisfiable(input);
		assertDescriptionSourcesExclusive(input);
		// #66 前置校验：密级必须是布尔（在解析/写入之前，零 HTTP）。
		if (input.confidential !== undefined) assertConfidentialFlag(input.confidential);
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
		let confidential: boolean | undefined;
		if (input.confidential !== undefined) {
			// #66：密级写走已验证端点，并**回读**确认（写后回读不匹配 ⇒ 响亮失败）。
			confidential = (await setConfidentialById(cli, wire.id, input.confidential)).confidential;
			changed.push("confidential");
		}
		if (changed.length === 0)
			throw new Error("update 需提供 title / description / confidential 中的至少一项");
		const brief = await issueOpBrief(cli, {
			...wire,
			...(input.title !== undefined ? { title: input.title } : {}),
		});
		return {
			ok: true,
			ref,
			updated: changed,
			...(confidential !== undefined ? { confidential } : {}),
			number: brief.number,
			id: brief.id,
			state: brief.state,
			title: brief.title,
			urlHint: brief.urlHint,
			webUrl: brief.webUrl,
			oneLiner: brief.oneLiner,
			...(wire.resolvedBy ? { resolvedBy: wire.resolvedBy } : {}),
			hygiene: combineHygiene(...hygieneLists),
		};
	} catch (err) {
		throw err instanceof OneDevError ? err : new OneDevError(translateError(err), undefined, true);
	}
}
