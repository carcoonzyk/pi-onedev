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
import type { ErrorCode } from "./client.js";
import { DEFAULT_CLOSED_STATES, DEFAULT_REOPEN_STATE } from "./config.js";
import {
	bareRefAmbiguousText,
	batchItemError,
	classifyErrorCode,
	issueNotInProjectText,
	suspectedInternalIdText,
	translateError,
} from "./errors.js";
import { briefIssue, buildOpBrief, parseIssueRef, qv } from "./format.js";
import { guardWayfinderMaps } from "./map-guard.js";
import { listProjects, resolveProject } from "./projects.js";
import { analyzeAndFix, combineHygiene } from "./text-hygiene.js";
import type { Issue, IssueFields, OpBrief } from "./types.js";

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

/**
 * Server-side page-size ceiling: IssueResource.queryIssues rejects
 * count > RestConstants.MAX_PAGE_SIZE (=100) with 422/400 for non-admin
 * accounts (onedev server-core IssueResource.java ~L268-289,
 * RestConstants.java). The client clamps instead of letting the call die.
 */
export const ONEDEV_MAX_PAGE_SIZE = 100;

/** Clamp a requested page limit to the OneDev server ceiling (告知而非静默：clamped=true 时调用方必须回 hint）。 */
export function clampPageLimit(limit?: number): { limit: number; clamped: boolean } {
	const raw = limit ?? ONEDEV_MAX_PAGE_SIZE;
	const clamped = raw > ONEDEV_MAX_PAGE_SIZE;
	return { limit: Math.min(Math.max(1, Math.floor(raw)), ONEDEV_MAX_PAGE_SIZE), clamped };
}

/** Result of {@link listIssuesDetailed}: issues plus 傻瓜化 hints. */
export interface ListIssuesResult {
	issues: Issue[];
	/** Present when the caller-requested single-page count exceeded the server ceiling and was clamped to 100. */
	hint?: string;
}

/**
 * listIssues with foolproof metadata ({@link listIssues} keeps the bare-array shape).
 *
 * - On the paged path (offset omitted), `limit` is the total issues to fetch;
 *   client.ts getPaged loops batches of <= ONEDEV_MAX_PAGE_SIZE across pages.
 * - On the `offset` path (single-page window), single-request `count` is clamped
 *   to ONEDEV_MAX_PAGE_SIZE=100 (non-admin accounts get a hard 4xx from
 *   IssueResource otherwise); the response carries an explicit `hint` whenever
 *   clamping happened.
 */
export async function listIssuesDetailed(
	cli: OneDevClient,
	opts: ListIssuesOpts = {}
): Promise<ListIssuesResult> {
	try {
		const query = issueScopeQuery(opts);
		if (opts.offset !== undefined) {
			// offset path = single-page window (no continuation; see doc above).
			const { limit: count, clamped } = clampPageLimit(opts.limit);
			const hint = clamped
				? `单页窗口 count 已钳制到服务端上限 ${ONEDEV_MAX_PAGE_SIZE}（OneDev RestConstants.MAX_PAGE_SIZE；非 admin 账号 count>100 会被服务端直接拒绝）`
				: undefined;
			const issues = await cli.get<Issue[]>("/issues", {
				offset: opts.offset,
				count,
				query,
			});
			return { issues, ...(hint ? { hint } : {}) };
		}
		return {
			issues: await cli.getPaged<Issue>("/issues", { query }, opts.limit),
		};
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}

export async function listIssues(cli: OneDevClient, opts: ListIssuesOpts = {}): Promise<Issue[]> {
	return (await listIssuesDetailed(cli, opts)).issues;
}

/** Result of {@link briefGlobalIssues}: briefs plus an optional degradation hint. */
export interface GlobalBriefResult {
	briefs: ReturnType<typeof briefIssue>[];
	/** Present only when the projectId→path mapping could not be built and urlHints degraded to "#N". */
	hint?: string;
}

/**
 * R2 #15 — shape list results into IssueBriefs.
 *
 * With a project scope, briefIssue already emits complete "path#N" urlHints.
 * On the GLOBAL (no-project) path the wire issues carry `projectId`, so we
 * build a projectId→path map with ONE projects.list call and complete every
 * "#N" to "path#N" (the ambiguous bare-"#N" shape was the root of the #4
 * mis-close incident). If the mapping call fails we degrade to the old
 * behavior but SAY SO via `hint` instead of failing the whole list.
 */
export async function briefGlobalIssues(
	cli: OneDevClient,
	wires: Issue[],
	project?: string | null
): Promise<GlobalBriefResult> {
	const briefs = wires.map((w) => briefIssue(w, { project: project ?? null }));
	if (project) return { briefs };
	const ids = [
		...new Set(
			wires.map((w) => w.projectId ?? w.project).filter((v): v is number => typeof v === "number")
		),
	];
	if (ids.length === 0) return { briefs };
	try {
		const projects = await listProjects(cli, { limit: 500 });
		const pathById = new Map(projects.map((p) => [p.id, p.path]));
		return {
			briefs: wires.map((w, i) => {
				const pid = w.projectId ?? w.project;
				const path = typeof pid === "number" ? pathById.get(pid) : undefined;
				return path ? briefIssue(w, { project: path }) : briefs[i];
			}),
		};
	} catch {
		return {
			briefs,
			hint: '项目路径解析失败，urlHint 退化为 "#N" 形式；引用工单时请补全为完整的 "projectPath#N"',
		};
	}
}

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
async function pathOfProjectId(cli: OneDevClient, projectId: number): Promise<string | undefined> {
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

export interface IssueWithFields extends ResolvedIssue {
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
 * #5 unified brief builder: resolve the project path for a wire issue and
 * shape the standard single-op brief (ref/number/id/state/title/urlHint/
 * webUrl/oneLiner). Falls back to `#N` + webUrl:null when the path cannot be
 * resolved — never throws.
 */
export async function issueOpBrief(
	cli: OneDevClient,
	wire: Pick<Issue, "number"> & {
		id: number;
		title?: string;
		state?: string;
		projectId?: number;
		project?: number;
	},
	opts: { projectPath?: string | null; fromState?: string | null } = {}
): Promise<OpBrief> {
	const pid = wire.projectId ?? wire.project;
	const path =
		opts.projectPath ?? (pid !== undefined ? await pathOfProjectId(cli, Number(pid)) : undefined);
	return buildOpBrief({
		server: cli.server,
		projectPath: path,
		number: wire.number,
		id: wire.id,
		title: wire.title,
		state: wire.state,
		fromState: opts.fromState,
	});
}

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

export async function transitionIssue(
	cli: OneDevClient,
	ref: string,
	toState: string,
	comment?: string,
	defaultProject?: string,
	stateCandidates?: readonly string[]
): Promise<TransitionResult> {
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
			fields: {},
			...(comment ? { comment } : {}),
		});
	} catch (err) {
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
				await transitionIssue(cli, ref, targetState, opts.comment, opts.defaultProject, candidates)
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
		opts.stateCandidates
	);
}
