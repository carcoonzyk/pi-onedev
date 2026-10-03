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
}

export async function createIssue(
	cli: OneDevClient,
	params: { projectId: number; title: string; description?: string }
): Promise<CreateIssueResult> {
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
		const created = await cli.post("/issues", body);
		id = Number(created);
		hygiene = combineHygiene(titleH.notices, descH?.notices);
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
	try {
		const wire = await cli.get<Issue>(`/issues/${id}`);
		if (!wire || typeof (wire as Issue).number !== "number") return { id, hygiene };
		const brief = await issueOpBrief(cli, wire as Issue);
		return { ...brief, id, hygiene };
	} catch {
		// Post-create enrichment is best effort: the create itself succeeded.
		return { id, hygiene };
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
