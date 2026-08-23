/**
 * Output shaping helpers (SPEC "输出精简": brief by default, verbose = full).
 * Also hosts the issue-reference grammar and OneDev query-value quoting.
 */

import type {
	Build,
	Issue,
	IssueBrief,
	IssueComment,
	Project,
	ProjectBrief,
	PullRequest,
} from "./types.js";

/** Quote a value for the OneDev issue query language (double quotes). */
export function qv(value: string): string {
	return `"${value.replace(/"/g, '\\"')}"`;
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
	throw new Error(`invalid issue reference "${ref}" — use "projectPath#123", "#123" or "123"`);
}

export interface IssueBriefOpts {
	project?: string | null;
	assignees?: string[] | null;
}

export function briefIssue(wire: Issue, opts: IssueBriefOpts = {}): IssueBrief {
	const projectPath = opts.project ?? null;
	return {
		project: projectPath,
		number: wire.number,
		id: wire.id,
		title: wire.title,
		state: wire.state,
		assignees: opts.assignees === undefined ? null : opts.assignees,
		submitDate: wire.submitDate ?? null,
		urlHint: projectPath ? `${projectPath}#${wire.number}` : `#${wire.number}`,
	};
}

export function briefProject(wire: Project): ProjectBrief {
	return {
		id: wire.id,
		path: wire.path,
		name: wire.name,
		description: wire.description ?? null,
		createDate: wire.createDate ?? null,
	};
}

export interface CommentBrief {
	id: number;
	userId: number | null;
	date: string | null;
	content: string;
}

export function briefComment(wire: IssueComment): CommentBrief {
	return {
		id: wire.id,
		userId: wire.userId ?? null,
		date: wire.date ?? null,
		content: wire.content,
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

export function briefBuild(wire: Build): BuildBrief {
	return {
		id: wire.id,
		number: wire.number,
		status: wire.status ?? null,
		projectPath: wire.projectPath ?? null,
		jobName: wire.jobName ?? null,
		finishDate: wire.finishDate ?? null,
	};
}
