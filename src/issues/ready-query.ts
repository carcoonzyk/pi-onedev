/**
 * ready 前沿的**查询构造**面：把「未指派 / 叶子性 / 图归属 / 阻塞」下推成一条 OneDev
 * query（pi-onedev#96 从 `src/ready.ts` 抽出，`#72` 补上最后的阻塞轴）。
 *
 * ---------------------------------------------------------------------------
 * 目标 query（PI-onedev#96 + #72）
 * ---------------------------------------------------------------------------
 *   GET /issues?query=
 *     "Project" is "<P>"                                                    (scope)
 *     and "State" is not "<X>" [and …]                                      (closedStates)
 *     and any "Parent Issue" matching ("Project" is "<P>" and "Number" is "<N>")  (mapRef only)
 *     and not (has any "Sub Issues")                                        (leaf-only)
 *     and not ("Type" is "map")                                             (map exclusion, primary)
 *     and not ("Tags" is "wayfinder:map")                                   (map exclusion, legacy)
 *     and "Assignees" is empty
 *     and not (any "Blocked By" matching ("State" is not "<X>" …))           (blocking, #72)
 *     and "Title" contains "<prefix>"                                       (optional)
 *     and <raw caller query>                                                (optional, LAST)
 *
 * Evidence: `"Assignees" is empty` compiles to NOT EXISTS (#86)；`any "Parent
 * Issue" matching (#N)` returns a whole map's children in one request (#87)；
 * `any "<spec name>" matching (…)` compiles to an EXISTS sub-query
 * (`LinkMatchCriteria.java`), `not (…)` to NOT EXISTS. `"<Field>" is "…"` 对多值 ChoiceField
 * 是成员判定（live 实测 2026-10-26：`"Tags" is "wayfinder:map"` 命中 pi-onedev#150/#62，
 * `"Type" is "map"` 命中 `Type: ["wayfinder","map"]` 的地图票，`not (…)` 则是补集）——
 * 故地图排除可以用**字段谓词**表达，而不必退回标题启发式。
 *
 * ---------------------------------------------------------------------------
 * 阻塞谓词的方向性（`#72`，靠 `#97` 给 spec 3 补的 opposite 名）
 * ---------------------------------------------------------------------------
 * `#97` 在实例侧给 `Blocks` 补了 opposite 名 `Blocked By`，于是方向在 DSL 层分离
 * （全域实测 76 票 / 86 邻居 0 违规）：
 *
 *   `x ∈ any "Blocks"     matching (S)` ⟺ ∃**出边** x→y 且 y ⊨ S   // 我阻塞别人
 *   `x ∈ any "Blocked By" matching (S)` ⟺ ∃**入边** y→x 且 y ⊨ S   // 别人阻塞我
 *
 * ready 要的是**后者**：自己作为 source 阻塞别人，绝不能把自己踢出前沿
 * （pi-onedev#2 的方向性回归）。所以默认名是 `Blocked By`，而 `Blocks` 是错的方向——
 * 这是合法语法但语义错的变异，由 `test/guards/ready-pushdown.guard.test.ts` 点名。
 *
 * 名字是**唯一可用**的定位方式：没有 link-spec 枚举端点（`/~api/link-specs` 404，#84），
 * DSL 只吃名字。实例缺该名时服务端拒绝（语法错 406；未知 spec 名 live 实测
 * `HTTP 500 Link spec not found: <name>`）⇒ 调用侧必须报**结构化错误**点名叫缺哪个，
 * 绝不静默退回未过滤集合（见 `src/ready.ts` 的 `wrapBlockingPushdownFailure`）。
 *
 * REQUEST BUDGET (machine-checked by `test/guards/ready-pushdown.guard.test.ts`):
 *   **exactly 1**, independent of N (the project's non-terminal issue count) and
 *   independent of whether blocking is filtered — since `#72` the blocking axis
 *   is a query predicate, so there is no `1 + K + M` tail any more. Structural,
 *   not luck: the list is fetched as a SINGLE-PAGE WINDOW (the `offset` path),
 *   which takes exactly one request **by construction** — there is no
 *   continuation loop left that *could* add a second one, whatever the
 *   limit/page-size arithmetic says. Asking for `limit + 1` rows also makes
 *   truncation provable instead of silently paged away. (getPaged would still
 *   cost 1 for `limit < 100`, but its bound then depends on that arithmetic;
 *   the window removes the dependency.)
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
import { TAG_FIELD, TYPE_FIELD, WAYFINDER_MAP_TAG, WAYFINDER_MAP_TYPE } from "../map-guard.js";

/**
 * Link spec 1's stock display NAME — the string the OneDev query DSL accepts in
 * `has any "<name>"`. The numeric spec id is NOT usable in the DSL (there is no
 * link-spec enumeration endpoint: `/~api/link-specs` is a 404, #84).
 */
export const SUB_ISSUES_LINK_NAME = "Sub Issues";

/** vNext E fallback when the tool layer passes no config-derived list. */
export const DEFAULT_READY_CLOSED_STATES = ["Closed"];

/**
 * Default blocking link spec **name** (pi-onedev#72).
 *
 * `Blocked By` is the opposite name `#97` added to `Blocks` (spec 3), i.e. the
 * INCOMING side: `any "Blocked By" matching (S)` matches x when some y → x and
 * y ⊨ S. Using `Blocks` here would flip the direction and eject the issues we
 * block ourselves (pi-onedev#2). Numeric spec ids are NOT usable in the DSL —
 * there is no link-spec enumeration endpoint (`/~api/link-specs` is a 404, #84).
 */
export const DEFAULT_READY_BLOCKING_LINK_NAMES: readonly string[] = ["Blocked By"];

/**
 * 地图排除是**两条**子句，缺一条就漏一种形态（pi-onedev#153）：
 *   ① `not ("Type" is "map")` —— 主判据；`Type` 已是多值 ChoiceField，`is` 是成员判定。
 *   ② `not ("Tags" is "wayfinder:map")` —— 迁移期兜底；存量地图目前只有旧标签，迁移属 #152。
 *
 * 判据常量与 `map-guard.ts` 同源（同一个导出），不在这里另写一份字面量。
 */
function mapExclusionClauses(): string[] {
	return [
		`not (${qv(TYPE_FIELD)} is ${qv(WAYFINDER_MAP_TYPE)})`,
		`not (${qv(TAG_FIELD)} is ${qv(WAYFINDER_MAP_TAG)})`,
	];
}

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
 * chain, the optional map anchor, the leaf-only / unassigned predicates, the
 * blocking predicates (#72), the optional title prefix, then any raw caller
 * query verbatim (last, wins precedence on collision). Every injected value
 * passes through qv() escaping.
 */
export function buildReadyQuery(params: {
	closedStates: readonly string[];
	/**
	 * Link spec NAMES treated as blocking (INCOMING side). REQUIRED: the default
	 * lives in {@link DEFAULT_READY_BLOCKING_LINK_NAMES} and is applied by the
	 * caller, so there is exactly one place that decides "what blocks us".
	 */
	blockingLinkNames: readonly string[];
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
	// 地图排除（pi-onedev#153）：空地图根节点没有 Sub Issues 边，叶子谓词抱不住它。
	// 判据与 Map Guard **同一组常量**（`map-guard.ts`），且是字段轴而不是标题轴：标题
	// 正则对现存真地图全 MISS（#153 实测）。新旧双形态各一条子句（见 mapExclusionClauses）。
	parts.push(...mapExclusionClauses());
	parts.push(`"Assignees" is empty`);
	parts.push(...blockingClauses(params.blockingLinkNames, params.closedStates));
	if (params.titlePrefix && params.titlePrefix.length > 0)
		parts.push(`"Title" contains ${qv(params.titlePrefix)}`);
	if (params.query && params.query.length > 0) parts.push(params.query);
	return parts.join(" and ");
}

/**
 * Blocking predicates (pi-onedev#72): one `not (any "<name>" matching (…))` per
 * configured name, ANDed — so a candidate is ready only when **no** open issue
 * blocks it through **any** of those link specs (union of blocking specs).
 *
 * Each name is one link spec's INCOMING side; the inner criteria is the *open*
 * predicate (`"State" is not "<closed>"` chain), so a blocker that already
 * reached a terminal state stops blocking — same semantics the deleted
 * per-candidate scan implemented, now decided server-side.
 *
 * Empty `closedStates` would leave the inner group empty (`matching ()` is a
 * 406), so it degenerates to `not (has any "<name>")` — "any incoming link at
 * all blocks", which is the honest meaning of "nothing is terminal".
 */
function blockingClauses(
	blockingLinkNames: readonly string[],
	closedStates: readonly string[]
): string[] {
	const open = closedStates.map((cs) => `"State" is not ${qv(cs)}`).join(" and ");
	return blockingLinkNames.map((name) =>
		open.length === 0 ? `not (has any ${qv(name)})` : `not (any ${qv(name)} matching (${open}))`
	);
}
