/**
 * ready 前沿的**查询构造**面：把「未指派 / 叶子性 / 图归属」下推成一条 OneDev
 * query（pi-onedev#96 从 `src/ready.ts` 抽出，模块尺寸回落健康基准线）。
 *
 * ---------------------------------------------------------------------------
 * 目标 query（PI-onedev#96）
 * ---------------------------------------------------------------------------
 *   GET /issues?query=
 *     "Project" is "<P>"                                                    (scope)
 *     and "State" is not "<X>" [and …]                                      (closedStates)
 *     and any "Parent Issue" matching ("Project" is "<P>" and "Number" is "<N>")  (mapRef only)
 *     and not (has any "Sub Issues")                                        (leaf-only)
 *     and "Assignees" is empty
 *     and "Title" contains "<prefix>"                                       (optional)
 *     and <raw caller query>                                                (optional, LAST)
 *
 * Evidence: `"Assignees" is empty` compiles to NOT EXISTS (#86); `any "Parent
 * Issue" matching (#N)` returns a whole map's children in one request (#87).
 *
 * REQUEST BUDGET (machine-checked by test/guards/ready-pushdown.guard.test.ts):
 *   - without `blockingSpecIds`: **exactly 1**, independent of N (the project's
 *     non-terminal issue count). Structural, not luck: the list is fetched as a
 *     SINGLE-PAGE WINDOW (the `offset` path), which takes exactly one request
 *     **by construction** — there is no continuation loop left that *could* add
 *     a second one, whatever the limit/page-size arithmetic says. Asking for
 *     `limit + 1` rows also makes truncation provable instead of silently paged
 *     away. (getPaged would still cost 1 for `limit < 100`, but its bound then
 *     depends on that arithmetic; the window removes the dependency.)
 *   - with `blockingSpecIds`: `1 + K + M` — K = rows on that page (one `/links`
 *     each, needed because link directionality is NOT queryable here; see
 *     `src/ready.ts`), M = distinct OPEN incoming neighbours (one
 *     GET /issues/{id} each).
 *
 * QUERY GRAMMAR TRAPS (live-verified 406s, #86/#87 — all three are load-bearing):
 *   1. `not` MUST carry parentheses: `not (has any "Sub Issues")`. A bare
 *      `not has any …` is a 406.
 *   2. the `has any` operator takes NO quotes: `has any "Sub Issues"`. Writing
 *      `"has any" "Sub Issues"` is a 406.
 *   3. a map anchor needs two separate conjuncts: `"Number" is "path#N"` is a
 *      406 (Invalid number), so the outer `"Project"` and the parenthesised
 *      inner `"Project"` are each formed once.
 */

import { OneDevError } from "../client.js";
import { parseIssueRef, qv } from "../format.js";

/**
 * Link spec 1's stock display NAME — the string the OneDev query DSL accepts in
 * `has any "<name>"`. The numeric spec id is NOT usable in the DSL (there is no
 * link-spec enumeration endpoint: `/~api/link-specs` is a 404, #84).
 */
export const SUB_ISSUES_LINK_NAME = "Sub Issues";

/** vNext E fallback when the tool layer passes no config-derived list. */
export const DEFAULT_READY_CLOSED_STATES = ["Closed"];

export interface ReadyScope {
	/** Effective project: `mapRef`'s own project path, else `project`. */
	project: string;
	/** Per-project issue number of the map anchor, when `mapRef` was given. */
	mapNumber?: number;
}

/**
 * Resolve the frontier's scope from `project` / `mapRef`.
 *
 * #96 design ruling: the map anchor is a NEW `mapRef` parameter, never an
 * overload of `project`. Reasons that are not style preferences:
 *   1. `project` is consumed as `"Project" is <full path>` (path semantics, see
 *      issues/query.ts). Putting `pi-onedev#84` there matches NOTHING —
 *      silently returning an empty frontier is the worst failure shape,
 *      because it is indistinguishable from "no claimable ticket".
 *   2. The anchor needs two conjuncts (outer `"Project"` + inner `"Project"`),
 *      and one parameter cannot occupy two slots with a single truth.
 *   3. Reusing `project` would erase the legitimate project-wide scan (no map).
 *   4. One parameter slot = one source of truth: when both are given and
 *      disagree we fail fast BEFORE any HTTP, instead of emitting a `"Project"`
 *      double conjunct that silently returns zero rows.
 */
export function resolveReadyScope(params: { project?: string; mapRef?: string }): ReadyScope {
	const rawMapRef = params.mapRef?.trim();
	let refProject: string | null = null;
	let mapNumber: number | undefined;
	if (rawMapRef) {
		try {
			const parsed = parseIssueRef(rawMapRef);
			refProject = parsed.projectPath;
			mapNumber = parsed.number;
		} catch (err) {
			throw new OneDevError(
				`ready: mapRef "${rawMapRef}" 不是合法工单引用（期望 "#84" / "pi-onedev#84" / "84"）：${(err as Error).message}`,
				undefined,
				true,
				{ code: "VALIDATION" }
			);
		}
	}

	const givenProject = params.project?.trim();
	if (refProject && givenProject && refProject !== givenProject)
		throw new OneDevError(
			`ready: project 与 mapRef 的项目不一致（project="${givenProject}" / mapRef="${rawMapRef}" ⇒ "${refProject}"）——拒绝发请求：一个参数槽只允许一个真相源，双写 "Project" 合取会静默零行`,
			undefined,
			true,
			{ code: "VALIDATION" }
		);

	const project = refProject ?? givenProject;
	if (!project)
		throw new OneDevError(
			'ready: 缺少项目范围——请给 project（完整路径）或带项目前缀的 mapRef（如 "pi-onedev#84"）；只给 "#84" 时必须同时给 project',
			undefined,
			true,
			{ code: "VALIDATION" }
		);

	return { project, ...(mapNumber !== undefined ? { mapNumber } : {}) };
}

/**
 * Compose the non-Project part of the ready query: the closedStates `not`
 * chain, the optional map anchor, the leaf-only and unassigned predicates, the
 * optional title prefix, then any raw caller query verbatim (last, wins
 * precedence on collision). Every injected value passes through qv() escaping.
 */
export function buildReadyQuery(params: {
	closedStates: readonly string[];
	map?: { projectPath: string; number: number };
	titlePrefix?: string;
	query?: string;
}): string {
	const parts: string[] = [];
	for (const cs of params.closedStates) parts.push(`"State" is not ${qv(cs)}`);
	if (params.map)
		parts.push(
			`any "Parent Issue" matching ("Project" is ${qv(params.map.projectPath)} and "Number" is ${qv(String(params.map.number))})`
		);
	// Leaf-only: a map root or any parent with Sub Issues is not claimable.
	// Parens are grammar, not layout (trap 1); the operator name is unquoted (trap 2).
	parts.push(`not (has any ${qv(SUB_ISSUES_LINK_NAME)})`);
	parts.push(`"Assignees" is empty`);
	if (params.titlePrefix && params.titlePrefix.length > 0)
		parts.push(`"Title" contains ${qv(params.titlePrefix)}`);
	if (params.query && params.query.length > 0) parts.push(params.query);
	return parts.join(" and ");
}
