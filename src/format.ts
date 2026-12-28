/**
 * Output shaping helpers (SPEC "输出精简": brief by default, verbose = full).
 * Also hosts the issue-reference grammar and OneDev query-value quoting.
 */

import { invalidIssueRefText } from "./errors.js";
import type {
	Build,
	Issue,
	IssueBrief,
	IssueComment,
	OpBrief,
	Project,
	ProjectBrief,
	PullRequest,
} from "./types.js";

/**
 * Quote a value for the OneDev issue query language (double quotes).
 *
 * Backslash MUST be escaped FIRST: in the IssueQuery grammar the Quoted rule
 * is `'"' ('\\'.|~[\\"])+? '"'` — `\\` is an escape character and an escaped
 * char is consumed verbatim, so a raw backslash inside a value would eat the
 * following char (e.g. a closing quote) or make the whole query unparseable
 * (MalformedQuery). Evidence: onedev server-core IssueQuery.g4 lexer rule
 * `Quoted` (unescaping rides on the same rule via IssueQuery.parse/QueryUtils).
 */
export function qv(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Parse an issue reference: `projectPath#number`, `#number`, or bare number.
 * Bare/`#number` forms require a project from context.
 */
export function parseIssueRef(ref: string): { projectPath: string | null; number: number } {
	const trimmed = ref.trim();
	const m = /^(?:([^"#]+))?#(\d+)$/.exec(trimmed);
	if (m) {
		return { projectPath: m[1] && m[1].length > 0 ? m[1] : null, number: Number(m[2]) };
	}
	if (/^\d+$/.test(trimmed)) return { projectPath: null, number: Number(trimmed) };
	throw new Error(invalidIssueRefText(ref));
}

// ---------------------------------------------------------------------------
// #5 unified single-op brief (status symbols + one-liner + webUrl)
// ---------------------------------------------------------------------------

/** Single source of truth for issue-state symbols across the whole plugin. */
const STATE_SYMBOLS: Record<string, string> = {
	open: "🔵",
	closed: "✅",
	merged: "🟣",
	rejected: "❌",
};
const UNKNOWN_STATE_SYMBOL = "⚪";

/** Symbol for a state name (case-insensitive); ⚪ for unknown/missing states. */
function statusSymbol(state?: string | null): string {
	if (!state) return UNKNOWN_STATE_SYMBOL;
	return STATE_SYMBOLS[state.toLowerCase()] ?? UNKNOWN_STATE_SYMBOL;
}

/** Render the one-line markdown summary: `[ref ✅ Open->Closed] title` / `[ref 🔵] title`. */
function opOneLiner(params: {
	ref: string;
	title?: string | null;
	state?: string | null;
	fromState?: string | null;
}): string {
	const arrow =
		params.fromState != null && params.state ? ` ${params.fromState}->${params.state}` : "";
	return `[${params.ref} ${statusSymbol(params.state)}${arrow}] ${params.title ?? ""}`.trimEnd();
}

/** Build the unified single-op brief (webUrl via projectUrls, same server-base rule as briefProject). */
export function buildOpBrief(params: {
	server?: string | null;
	projectPath?: string | null;
	number: number;
	id: number;
	title?: string | null;
	state?: string | null;
	fromState?: string | null;
}): OpBrief {
	const path = params.projectPath ? normalizeProjectPath(params.projectPath) : null;
	const ref = path ? `${path}#${params.number}` : `#${params.number}`;
	const urls = projectUrls(params.server ?? null, path ?? "");
	return {
		ref,
		number: params.number,
		id: params.id,
		...(params.state !== undefined && params.state !== null ? { state: params.state } : {}),
		...(params.title !== undefined && params.title !== null ? { title: params.title } : {}),
		urlHint: ref,
		webUrl: urls.webUrl,
		oneLiner: opOneLiner({
			ref,
			title: params.title,
			state: params.state,
			fromState: params.fromState,
		}),
	};
}

export interface IssueBriefOpts {
	project?: string | null;
}

export function briefIssue(wire: Issue, opts: IssueBriefOpts = {}): IssueBrief {
	const projectPath = opts.project ?? null;
	return {
		project: projectPath,
		number: wire.number,
		id: wire.id,
		title: wire.title,
		state: wire.state,
		// 🔴 不投影认领人（pi-onedev#206 §1 / #201 回修 B3）：唯一事实源是字段面 `fields.Assignees`，
		// 行内镜像在 list/search 上恒 null、在 frontier 上恒 []，只会诱发错误动作（误判"无人认领"）。
		submitDate: wire.submitDate ?? null,
		urlHint: projectPath ? `${projectPath}#${wire.number}` : `#${wire.number}`,
	};
}

/** Derive foolproof #1 clone/web/ssh URLs from server + flat projectPath (Gitea→OneDev mapped). */
export function projectUrls(
	server: string | null | undefined,
	projectPath: string
): {
	webUrl: string | null;
	cloneUrl: string | null;
	httpUrl: string | null;
	sshUrl: string | null;
} {
	if (!server || !projectPath) return { webUrl: null, cloneUrl: null, httpUrl: null, sshUrl: null };
	const base = server.replace(/\/+$/, "");
	const path = projectPath.replace(/^\/+/, "");
	const webUrl = `${base}/${path}`;
	// OneDev serves git over https at the same path; .git suffix is optional but canonical.
	const cloneUrl = `${webUrl}.git`;
	const httpUrl = `${base}/${path}`;
	// Derive sshUrl: git@host:path — strip scheme, use host without port for user@, keep full path.
	try {
		const u = new URL(base);
		const host = u.hostname;
		const sshUrl = `git@${host}:${path}.git`;
		return { webUrl, cloneUrl, httpUrl, sshUrl };
	} catch {
		return { webUrl, cloneUrl, httpUrl, sshUrl: null };
	}
}

/** Normalize a Gitea-style owner/repo (or owner/repo/sub) into OneDev flat projectPath. */
export function normalizeProjectPath(input: string): string {
	const t = input.trim().replace(/^\/+/, "").replace(/\/+$/, "");
	// OneDev flat path = exactly the Gitea path (slashes preserved); collapse duplicate slashes.
	return t.replace(/\/\/+/g, "/");
}

export function briefProject(wire: Project, server?: string | null): ProjectBrief {
	const urls = projectUrls(server ?? null, wire.path);
	return {
		id: wire.id,
		path: wire.path,
		name: wire.name,
		description: wire.description ?? null,
		createDate: wire.createDate ?? null,
		webUrl: urls.webUrl,
		cloneUrl: urls.cloneUrl,
		httpUrl: urls.httpUrl,
		sshUrl: urls.sshUrl,
	};
}

export interface CommentBrief {
	id: number;
	userId: number | null;
	date: string | null;
	content: string;
	/** 被编辑过几次；缺失 ⇒ 0（pi-onedev#191 / 决议 #186 Q4）。 */
	revisionCount: number;
	/** `revisionCount > 0` 的派生布尔：账本读者一眼看出「被改过」，不用二次 GET。 */
	edited: boolean;
}

export function briefComment(wire: IssueComment): CommentBrief {
	const revisionCount = wire.revisionCount ?? 0;
	return {
		id: wire.id,
		userId: wire.userId ?? null,
		date: wire.date ?? null,
		content: wire.content,
		revisionCount,
		edited: revisionCount > 0,
	};
}

export interface PullBrief {
	id: number;
	number: number;
	title: string;
	state: string | null;
	submitDate: string | null;
}

export function briefPull(wire: PullRequest): PullBrief {
	return {
		id: wire.id,
		number: wire.number,
		title: wire.title,
		state: wire.state ?? null,
		submitDate: wire.submitDate ?? null,
	};
}

export interface BuildBrief {
	id: number;
	number: number;
	status: string | null;
	projectPath: string | null;
	jobName: string | null;
	finishDate: string | null;
}

export function briefBuild(wire: Build, projectPath: string | null = null): BuildBrief {
	return {
		id: wire.id,
		number: wire.number,
		status: wire.status ?? null,
		projectPath,
		jobName: wire.jobName ?? null,
		finishDate: wire.finishDate ?? null,
	};
}
