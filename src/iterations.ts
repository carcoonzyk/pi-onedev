/**
 * onedev_iterations ops (v2 candidate, READ-ONLY): list / get.
 *
 * REST endpoints — source-verified in OneDev server-core
 * (数据库/onedev server-core/src/main/java/io/onedev/server/rest/resource):
 *   - GET /projects/{projectId}/iterations?offset&count&name&startBefore&
 *        startAfter&dueBefore&dueAfter&closed
 *        (ProjectResource.queryIterations, @Api order=750)
 *        Lists iterations in the project hierarchy (self + ancestors).
 *        `name` is a case-insensitive LIKE (supports `*`/`%` wildcards).
 *        `startBefore/After` and `dueBefore/After` are ISO-8601 dates.
 *   - GET /iterations/{iterationId}
 *        (IterationResource.getIteration, @Api order=100)
 *        Single iteration by its GLOBAL numeric id.
 *
 * No create/update/delete here — this is the read-only v2 candidate for
 * wayfinder (discover iterations/boards and inspect one by id).
 *
 * Wire fields (io.onedev.server.model.Iteration):
 *   id, name, description, startDay, dueDay, closed, project(nested)
 * startDay/dueDay are EPOCH DAYS (Long), NOT epoch millis — keep them raw so
 * wayfinder can compare/convert with an explicit timezone decision.
 */

import { OneDevError } from "./client.js";
import type { OneDevClient } from "./client.js";
import { translateError } from "./errors.js";
import { issueOpBrief, resolveIssue } from "./issues.js";
import { type ListCompleteness, listCompleteness } from "./list-envelope.js";
import { resolveProject } from "./projects.js";
import type { Iteration, IterationBrief, Project } from "./types.js";

export interface ListIterationsOpts {
	/** Project path or numeric id whose iteration hierarchy to scan. */
	project: string | number;
	/** Case-insensitive name filter (server expands `*`/`%` to a wildcard). */
	name?: string;
	/** Filter by closed state (server applies `closed = ?`). */
	closed?: boolean;
	/** ISO-8601 date: iteration starts on/before this day. */
	startBefore?: string;
	/** ISO-8601 date: iteration starts on/after this day. */
	startAfter?: string;
	/** ISO-8601 date: iteration is due on/before this day. */
	dueBefore?: string;
	/** ISO-8601 date: iteration is due on/after this day. */
	dueAfter?: string;
	limit?: number;
	offset?: number;
}

/**
 * 迭代列表（pi-onedev#112）：返回体带完整性三件套 `{returned, truncated, nextOffset}`
 * （改造前是裸数组：调用方无法回答“这是不是全集”）。
 */
export interface IterationListResult extends ListCompleteness {
	/** wire 形态原样透出（与改造前的裸数组逐项相等；本票只加完整性字段，不动 payload）。 */
	iterations: Iteration[];
}

/**
 * List iterations in a project's hierarchy (read-only).
 * Resolves the project path/id, then pages GET /projects/{id}/iterations.
 */
export async function listIterations(
	cli: OneDevClient,
	opts: ListIterationsOpts
): Promise<IterationListResult> {
	try {
		const project = await resolveProject(cli, opts.project);
		const query: Record<string, string | number | undefined> = {};
		if (opts.name !== undefined) query.name = opts.name;
		if (opts.closed !== undefined) query.closed = String(opts.closed);
		if (opts.startBefore !== undefined) query.startBefore = opts.startBefore;
		if (opts.startAfter !== undefined) query.startAfter = opts.startAfter;
		if (opts.dueBefore !== undefined) query.dueBefore = opts.dueBefore;
		if (opts.dueAfter !== undefined) query.dueAfter = opts.dueAfter;
		if (opts.offset !== undefined) {
			// 单页窗口（给了 offset 即绕过续页循环）：只发一次请求 ⇒ 保守完整性判据。
			const count = opts.limit ?? 100;
			const rows = await cli.get<Iteration[]>(`/projects/${project.id}/iterations`, {
				offset: opts.offset,
				count,
				...query,
			});
			return {
				...listCompleteness({ start: opts.offset, returned: rows.length, window: count }),
				iterations: rows,
			};
		}
		const paged = await cli.getPagedResult<Iteration>(
			`/projects/${project.id}/iterations`,
			query,
			opts.limit ?? 100
		);
		return { ...paged.completeness, iterations: paged.items };
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}

/** Get a single iteration by its global id (read-only). */
export async function getIteration(cli: OneDevClient, iterationId: number): Promise<Iteration> {
	try {
		return await cli.get<Iteration>(`/iterations/${iterationId}`);
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}

/** Trim the wire into the brief view (SPEC "输出精简"). */
export function briefIteration(wire: Iteration): IterationBrief {
	const proj = wire.project as Project | undefined;
	return {
		id: wire.id,
		name: wire.name,
		description: wire.description ?? null,
		closed: wire.closed,
		startDay: wire.startDay ?? null,
		dueDay: wire.dueDay ?? null,
		project: proj ? { id: proj.id, path: proj.path } : null,
	};
}

// ---------------------------------------------------------------------------
// 工单 ↔ 迭代（pi-onedev#65 排期轴）
// ---------------------------------------------------------------------------
// `POST /issues/{issueId}/iterations`（IssueResource.setIterations）的实体体是
// `List<Long>`——**数组本体**，不是 `{iterationIds:[...]}`；`[]` 即清空。
// 闸门：`canScheduleIssues`（403）；迭代必须属于工单所在项目的自/祖先层级，
// 否则 406 “Iteration is not defined in project hierarchy of the issue”。
// ---------------------------------------------------------------------------

/**
 * 工单所属迭代（pi-onedev#112）：`GET /issues/{id}/iterations` 回**全量数组**（无分页参数），
 * 所以总数**廉价可知** ⇒ 精确判据，且 `totalCount` 可以诚实地给出（不是拿返回条数冒充）。
 */
export interface IssueIterationListResult extends ListCompleteness {
	ref: string;
	number: number;
	id: number;
	totalCount: number;
	iterations: IterationBrief[];
}

/** 读工单所属迭代（`GET /issues/{id}/iterations`）。 */
export async function listIssueIterations(
	cli: OneDevClient,
	params: { ref: string; defaultProject?: string }
): Promise<IssueIterationListResult> {
	try {
		const wire = await resolveIssue(cli, params.ref, params.defaultProject);
		const op = await issueOpBrief(cli, wire, { projectPath: params.defaultProject });
		const raw = await cli.get<Iteration[]>(`/issues/${wire.id}/iterations`);
		const iterations = (Array.isArray(raw) ? raw : []).map(briefIteration);
		return {
			ref: op.ref,
			number: op.number,
			id: op.id ?? wire.id,
			totalCount: iterations.length,
			...listCompleteness({ start: 0, returned: iterations.length, totalCount: iterations.length }),
			iterations,
		};
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}

export interface IssueIterationSetResult {
	ref: string;
	number: number;
	id: number;
	iterationIds: number[];
}

/** 排期/取消排期：`POST /issues/{id}/iterations`，体是 id 数组本体。 */
export async function setIssueIterations(
	cli: OneDevClient,
	params: { ref: string; iterationIds: number[]; defaultProject?: string }
): Promise<IssueIterationSetResult> {
	// 入参校验在任何 HTTP 之前
	const ids = params.iterationIds.map((id) => {
		if (typeof id !== "number" || !Number.isInteger(id) || id <= 0)
			throw new OneDevError(
				`iterationIds 必须全部为 >=1 的整数（实际 ${JSON.stringify(id)}）`,
				undefined,
				true,
				{
					code: "VALIDATION",
					hint: '先用 onedev_act({action:"iterations"}) 列出项目迭代拿 id；清空用 iterationAction:"unschedule"',
				}
			);
		return id;
	});
	try {
		const wire = await resolveIssue(cli, params.ref, params.defaultProject);
		const op = await issueOpBrief(cli, wire, { projectPath: params.defaultProject });
		await cli.post(`/issues/${wire.id}/iterations`, ids);
		return { ref: op.ref, number: op.number, id: op.id ?? wire.id, iterationIds: ids };
	} catch (err) {
		// 406 在本端点几乎只有一种含义：迭代不在工单项目的层级里（参数问题，不是能力缺口）
		const status = (err as { status?: number })?.status;
		if (status === 406 && /iteration/i.test((err as Error).message))
			throw new OneDevError((err as Error).message, 406, true, {
				code: "VALIDATION",
				hint: '迭代必须在工单所属项目的自/祖先层级内；用 onedev_act({action:"iterations"}) 查看该项目的迭代',
			});
		throw new OneDevError(translateError(err), status, true);
	}
}
