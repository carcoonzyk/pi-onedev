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
		if (changed.length === 0) throw new Error("update 需提供 title 和/或 description");
		const brief = await issueOpBrief(cli, {
			...wire,
			...(input.title !== undefined ? { title: input.title } : {}),
		});
		return {
			ok: true,
			ref,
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
		};
	} catch (err) {
		throw err instanceof OneDevError ? err : new OneDevError(translateError(err), undefined, true);
	}
}
