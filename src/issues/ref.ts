/**
 * Issue **引用解析** 面：`"projectPath#N"` / `"#N"` / `"N"` → wire issue（pi-onedev#45 从 `src/issues.ts` 拆出）。
 *
 * 双空间解析（#4）：number 空间优先（per-project number），miss 后按 GLOBAL internal id
 * 反查一次。`/issues` 的 REST 语义见 ./query.ts 模块头。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import { bareRefAmbiguousText, issueNotInProjectText, suspectedInternalIdText } from "../errors.js";
import { parseIssueRef, qv } from "../format.js";
import { resolveProject } from "../projects.js";
import type { Issue } from "../types.js";
import { listIssues } from "./query.js";

/** Wire issue possibly annotated when resolved via the global-id fallback (Issue #4). */
export interface ResolvedIssue extends Issue {
	/** Present only when the ref was resolved by reverse-looking up a global internal id. */
	resolvedBy?: string;
}

/** Reverse-lookup one issue by GLOBAL internal id (REST paths use ids). Null on 404; other errors rethrow so auth/network failures are not masked as "not found". */
async function fetchByInternalId(cli: OneDevClient, internalId: number): Promise<Issue | null> {
	try {
		const wire = await cli.get<Issue>(`/issues/${internalId}`);
		return wire && typeof wire.id === "number" ? wire : null;
	} catch (err) {
		if (err instanceof OneDevError && (err.status === 404 || err.message.includes("HTTP 404")))
			return null;
		throw err;
	}
}

/** Project path for a numeric project id (best effort; undefined when unresolvable). */
export async function pathOfProjectId(
	cli: OneDevClient,
	projectId: number
): Promise<string | undefined> {
	try {
		return (await resolveProject(cli, projectId)).path;
	} catch {
		return undefined;
	}
}

function asResolved(wire: Issue, viaInternalId: number, projectPath: string): ResolvedIssue {
	return { ...wire, resolvedBy: `id ${viaInternalId} -> ${projectPath}#${wire.number}` };
}

/** Best-effort scan for OTHER projects carrying the same per-project number (small limit) — used for bare refs without any project context. */
async function numberCandidates(cli: OneDevClient, number: number): Promise<string[]> {
	try {
		const rows = await listIssues(cli, { query: `"Number" is ${qv(String(number))}`, limit: 8 });
		const out: string[] = [];
		for (const r of rows) {
			if (r.number !== number) continue;
			const pid = r.projectId ?? r.project;
			const label =
				pid === undefined
					? `internal-id:${r.id}`
					: ((await pathOfProjectId(cli, Number(pid))) ?? `projectId:${pid}`);
			out.push(`${label}#${r.number}`);
			if (out.length >= 8) break;
		}
		return out;
	} catch {
		return [];
	}
}

/** Resolve an issue reference to its wire issue (internal id included).
 *
 * Dual-space resolution (#4):
 * 1. Number space first — per-project numbers via the Project criterion.
 * 2. On miss, reverse-lookup the number once as a GLOBAL internal id
 *    (`GET /issues/{id}`, same precedent as getIssueFields). A hit in the SAME
 *    project continues transparently with the real number/projectPath and the
 *    response carries `resolvedBy: "id N -> path#M"`; a hit in ANOTHER project
 *    refuses to silently retarget (mis-close risk) and reports suspected-id misuse.
 * 3. Bare `#N`/`N` without project context: try the id space, else list candidate projects.
 */
export async function resolveIssue(
	cli: OneDevClient,
	ref: string,
	defaultProject?: string
): Promise<ResolvedIssue> {
	const parsed = parseIssueRef(ref);
	const projectPath = parsed.projectPath ?? defaultProject;

	// No project anywhere: disambiguate across both spaces instead of just teaching format.
	if (!projectPath) {
		const byId = await fetchByInternalId(cli, parsed.number);
		const pid = byId ? (byId.projectId ?? byId.project) : undefined;
		if (byId && pid !== undefined) {
			const path = await pathOfProjectId(cli, Number(pid));
			if (path) return asResolved(byId, parsed.number, path);
		}
		throw new OneDevError(
			bareRefAmbiguousText(parsed.number, await numberCandidates(cli, parsed.number)),
			undefined,
			true
		);
	}

	const found = await listIssues(cli, {
		project: projectPath,
		query: `"Number" is ${qv(String(parsed.number))}`,
		limit: 5,
	});
	const hit = found.find((i) => i.number === parsed.number);
	if (hit) return hit;

	// Dual-space fallback (#4): create/get responses carry GLOBAL internal ids.
	const byId = await fetchByInternalId(cli, parsed.number);
	const pid = byId ? (byId.projectId ?? byId.project) : undefined;
	if (byId && pid !== undefined) {
		const realPath = await pathOfProjectId(cli, Number(pid));
		if (realPath) {
			if (realPath === projectPath) return asResolved(byId, parsed.number, realPath);
			throw new OneDevError(
				suspectedInternalIdText(ref, projectPath, realPath, byId.number),
				undefined,
				true
			);
		}
	}
	throw new OneDevError(issueNotInProjectText(projectPath, parsed.number), undefined, true);
}
