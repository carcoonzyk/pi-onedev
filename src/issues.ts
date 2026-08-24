/**
 * onedev_issues ops: list / get / create / update / close / reopen.
 *
 * Live-verified OneDev 16.5.6 REST semantics:
 * - GET  /issues?offset&count&query=<OneDev query language>
 *   (field names AND values need double quotes: `"State" is "Open"`)
 * - The endpoint takes NO project parameter; scope via the query language:
 *   `"Project" is "<full project path>"`. The value must be the FULL PATH
 *   (source: ProjectCriteria.java -> WildcardUtils.matchPath, wildcards ok);
 *   a bare project NAME matches nothing. Slashes MUST be %2F-encoded in the
 *   URL — a bare "/" makes the criterion silently match nothing. Our HTTP
 *   layer serializes params with URLSearchParams, which always emits %2F.
 * - POST /issues {projectId,title,description?,fields?} -> new id
 * - GET  /issues/{internalId}
 * - POST /issues/{id}/title | /description (raw scalar bodies)
 * - POST /issues/{id}/state-transitions {state,fields,comment}
 * Issue numbers are per-project; REST paths use the internal id, so number
 * references are resolved via `"Project" is "<path>" and "Number" is "<n>"`.
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { translateError } from "./errors.js";
import { parseIssueRef, qv } from "./format.js";
import { analyzeAndFix, combineHygiene } from "./text-hygiene.js";
import type { Issue, IssueFields } from "./types.js";

export interface ListIssuesOpts {
	/** Project path scope, e.g. "pi-onedev-smoke". */
	project?: string;
	/** "Open" | "Closed" | any project state name. */
	state?: string;
	/** Extra raw OneDev query criteria (and-combined). */
	query?: string;
	limit?: number;
	offset?: number;
}

function buildQuery(parts: string[]): string {
	return parts.filter((p) => p && p.length > 0).join(" and ");
}

/**
 * Build the server-side /issues `query` param.
 *
 * opts.project scopes via `"Project" is "<full path>"` (see module docs:
 * full-path values only — names silently match nothing). opts.state and
 * opts.query are and-combined.
 */
export function issueScopeQuery(opts: ListIssuesOpts): string | undefined {
	const parts: string[] = [];
	if (opts.project) parts.push(`"Project" is ${qv(opts.project)}`);
	if (opts.state) parts.push(`"State" is ${qv(opts.state)}`);
	if (opts.query) parts.push(opts.query);
	const q = buildQuery(parts);
	return q.length > 0 ? q : undefined;
}

export async function listIssues(cli: OneDevClient, opts: ListIssuesOpts = {}): Promise<Issue[]> {
	try {
		const query = issueScopeQuery(opts);
		if (opts.offset !== undefined) {
			return await cli.get<Issue[]>("/issues", {
				offset: opts.offset,
				count: opts.limit ?? 50,
				query,
			});
		}
		return await cli.getPaged<Issue>("/issues", { query }, opts.limit ?? 100);
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status);
	}
}

/** Resolve a per-project issue number to its wire issue (internal id included). */
export async function resolveIssue(
	cli: OneDevClient,
	ref: string,
	defaultProject?: string
): Promise<Issue> {
	const parsed = parseIssueRef(ref);
	const projectPath = parsed.projectPath ?? defaultProject;
	if (!projectPath)
		throw new Error(`issue reference "${ref}" needs a project ("projectPath#${parsed.number}")`);
	const found = await listIssues(cli, {
		project: projectPath,
		query: `"Number" is ${qv(String(parsed.number))}`,
		limit: 5,
	});
	const hit = found.find((i) => i.number === parsed.number);
	if (!hit) throw new Error(`issue ${projectPath}#${parsed.number} not found`);
	return hit;
}

export interface IssueWithFields extends Issue {
	fields: IssueFields;
}

export async function getIssueFields(cli: OneDevClient, internalId: number): Promise<IssueFields> {
	return cli.get<IssueFields>(`/issues/${internalId}/fields`);
}

export async function getIssue(
	cli: OneDevClient,
	ref: string,
	defaultProject?: string
): Promise<IssueWithFields> {
	const wire = await resolveIssue(cli, ref, defaultProject);
	const fields = await getIssueFields(cli, wire.id);
	return { ...wire, fields };
}

/**
 * Create an issue. Title AND description pass through text-hygiene first:
 * literal escapes are auto-fixed, mojibake suspects only warned about
 * (notices ride back as `hygiene`, omitted when clean).
 */
export async function createIssue(
	cli: OneDevClient,
	params: { projectId: number; title: string; description?: string }
): Promise<{ id: number; hygiene?: string[] }> {
	try {
		const titleH = analyzeAndFix(params.title);
		const descH = params.description !== undefined ? analyzeAndFix(params.description) : null;
		const body: Record<string, unknown> = {
			projectId: params.projectId,
			title: titleH.fixed,
		};
		if (descH !== null && descH.fixed.length > 0) body.description = descH.fixed;
		const created = await cli.post("/issues", body);
		return {
			id: Number(created),
			hygiene: combineHygiene(titleH.notices, descH?.notices),
		};
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status);
	}
}

export interface BatchIssueInput {
	title: string;
	description?: string;
	project?: string;
}
export interface BatchIssueResult {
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
			});
		} catch (err) {
			results.push({ ok: false, title: it.title, error: translateError(err) });
		}
	}
	return {
		total: inputs.length,
		succeeded: results.filter((r) => r.ok).length,
		failed: results.filter((r) => !r.ok).length,
		results,
	};
}

export interface BatchUpdateInput {
	ref: string;
	title?: string;
	description?: string;
}
export interface BatchUpdateResult {
	ok: boolean;
	ref: string;
	updated?: string[];
	hygiene?: string[];
	error?: string;
}
export async function updateIssuesBatch(
	cli: OneDevClient,
	inputs: BatchUpdateInput[],
	defaultProject?: string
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
				hygieneLists.push(await updateIssueDescription(cli, wire.id, it.description));
				changed.push("description");
			}
			if (changed.length === 0) throw new Error("batch update 项需提供 title 和/或 description");
			results.push({
				ok: true,
				ref: it.ref,
				updated: changed,
				hygiene: combineHygiene(...hygieneLists),
			});
		} catch (err) {
			results.push({ ok: false, ref: it.ref, error: translateError(err) });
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

export interface TransitionResult {
	number: number;
	fromState?: string;
	toState: string;
}

export async function transitionIssue(
	cli: OneDevClient,
	ref: string,
	toState: string,
	comment?: string,
	defaultProject?: string
): Promise<TransitionResult> {
	const wire = await resolveIssue(cli, ref, defaultProject);
	await cli.post(`/issues/${wire.id}/state-transitions`, {
		state: toState,
		fields: {},
		...(comment ? { comment } : {}),
	});
	return { number: wire.number, fromState: wire.state, toState };
}

export function closeIssue(
	cli: OneDevClient,
	ref: string,
	comment?: string,
	defaultProject?: string
): Promise<TransitionResult> {
	return transitionIssue(cli, ref, "Closed", comment, defaultProject);
}

export function reopenIssue(
	cli: OneDevClient,
	ref: string,
	comment?: string,
	defaultProject?: string
): Promise<TransitionResult> {
	return transitionIssue(cli, ref, "Open", comment, defaultProject);
}
