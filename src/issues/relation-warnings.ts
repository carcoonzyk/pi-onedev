/**
 * 父子关系边的**连带告警判据**（pi-onedev#156 追加 · 实战踩坑）。
 *
 * ---------------------------------------------------------------------------
 * 病史（两个方向都被踩过）
 * ---------------------------------------------------------------------------
 * 实例有 4 条父子流转规则，父票状态**完全由子票派生**（子票有 Open ⇒ 父票 Open；有
 * In Progress/In Review ⇒ 父票 In Progress；全 Closed ⇒ 父票 In Review，见 `#158`）。
 *
 * 1. **父票方向**（`#156` 评论 6102）：对有子票的票手工设 `targetState` 几乎注定被下一次
 *    派生覆盖 ⇒ `derivationWarning`（本票是 spec 1 的 **source** 侧）。
 * 2. **子票方向**（实战反方向）：有人在**子票**上做正常的状态推进，父票（一张活地图）被
 *    连带推着走、还留下一串自动流转评论，当事人**完全不会意识到自己动了父票** ⇒
 *    `parentWarning`（本票是 spec 1 的 **target** 侧），且必须**点名父票的 web 引用**。
 *
 * ---------------------------------------------------------------------------
 * 为什么父票要额外 GET 一次（#156 评论 6117 的裁定）
 * ---------------------------------------------------------------------------
 * links 边只给 `sourceId/targetId`（internal id）。`internal id 1767` 对人不可读、对 agent
 * 等于「请再发一次请求去翻译」—— 把成本转嫁给调用方比自己付一次更差，且该告警只在
 * 「带 `targetState` 且本票有父票」这条窄路径上触发。故：**父票 id 补 1 次
 * `GET /issues/{id}` 取 `number`**，文案给出 `path#number` / `#number`。
 *
 * 降级（提示不是守卫）：该 GET 失败 / 返回体里 `number` 不可用（权限、已删除、字段缺失）
 * ⇒ **不让流转失败**，退回 `internal id <id>` 形态并在文案里说明「父票引用解析失败」；
 * 绝不产出 `#undefined` / `#null` / `#NaN` 之类的垃圾引用（{@link usableNumber} 是唯一闸门）。
 *
 * ---------------------------------------------------------------------------
 * 判据只此一份
 * ---------------------------------------------------------------------------
 * 方向性复用 `map-guard.ts` 的 `SPEC_SUB_ISSUES`（spec 1 = Sub Issues，source→target），
 * 不另写一套 spec 表：spec 1 边里本票作为 target 时它是**子票**（source 是父票），作为
 * source 时它是**父票**。spec 2(Related) 等其它边**两个方向都不是**父/子。
 *
 * ---------------------------------------------------------------------------
 * 请求预算（守卫 `state-transition-target.guard.test.ts` T11 逐一钉死）
 * ---------------------------------------------------------------------------
 * - 不带 `targetState` ⇒ **0** 次（调用方根本不进这里）；
 * - 带 `targetState`、本票**无父票**（含有子票的父票）⇒ **1** 次（仅 links）；
 * - 带 `targetState`、本票**有父票** ⇒ **2** 次（links + 每个父票 1 次 GET，常态 1 个父票）。
 * 两个方向**共用同一次** links 查询（不各查一次）。
 */

import type { OneDevClient } from "../client.js";
import { SPEC_SUB_ISSUES, fetchIssueById, fetchIssueLinks } from "../map-guard.js";
import type { IssueLink } from "../types.js";

/** 命中才出现的两个键（无命中 ⇒ **键不存在**，不是空字符串）。 */
export interface RelationWarnings {
	/** 本票是**父票**（有子票）⇒ 手工设的状态可能被派生覆盖。 */
	derivationWarning?: string;
	/** 本票是**子票**（有父票）⇒ 本次推进会把父票一起推走。 */
	parentWarning?: string;
}

/**
 * 一个父票引用：`id` 是 links 边给出的**事实**，`number` / `projectPath` 是**可缺省**的
 * 解析结果（缺省 ⇒ 文案退回 `internal id` 形态，不编造引用）。
 */
export interface ParentRef {
	id: number;
	number?: number;
	/** 仅在能**零额外请求**确认与子票同项目时才填（跨项目保持裸 `#number`，不猜路径）。 */
	projectPath?: string;
}

/**
 * 从一次 links 结果里判出两个方向（纯函数，零 HTTP / 零副作用；方向的**唯一**判据源）。
 *
 * `isParentSide` / `isChildSide` 的细节不再各写一份：spec 1 与 `sourceId !== 本票`
 * （排除自指）都在这里一次性判完。返回值只在本模块内流动（判据的唯一入口是
 * {@link relationWarningsFromLinks}），故不额外导出。
 */
function relationEdges(
	links: readonly IssueLink[],
	internalId: number
): { hasChild: boolean; parentIds: number[] } {
	const parentIds: number[] = [];
	let hasChild = false;
	for (const link of links) {
		if (!link || link.specId !== SPEC_SUB_ISSUES) continue;
		// 自指边（source === target === 本票）既不是自己的子票也不是自己的父票。
		if (link.sourceId === link.targetId) continue;
		if (link.sourceId === internalId) hasChild = true;
		if (link.targetId !== internalId) continue;
		if (!parentIds.includes(link.sourceId)) parentIds.push(link.sourceId);
	}
	return { hasChild, parentIds };
}

/** 只有正整数才是**可用**的 web 引用数字（`undefined/null/NaN/0/-1/1.5` 全部不算）。 */
function usableNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** 单个父票的引用标签：解析成功 ⇒ `path#number` / `#number`，否则 `internal id <id>`。 */
function parentRefLabel(ref: ParentRef): string {
	if (!usableNumber(ref.number)) return `internal id ${ref.id}`;
	return ref.projectPath ? `${ref.projectPath}#${ref.number}` : `#${ref.number}`;
}

/**
 * 父票方向告警文案（`#156` 评论 6117）。**必须点名父票的 web 引用**：只说「小心父票」等于
 * 没说。`unresolved` 为未被解析成 `#number` 的父票个数 ⇒ 文案显式声明降级，而不是让
 * `internal id 1767` 冒充可读引用。
 */
function parentWarningText(refs: readonly ParentRef[], unresolved: number): string {
	const labels = refs.map(parentRefLabel).join("、");
	const degraded =
		unresolved > 0
			? `（父票引用解析失败：${unresolved} 个父票无法取回编号，上面按 internal id 给出，可用 GET /issues/{id} 复核）`
			: "";
	return `本票是**子票**，它有父票：${labels}。实例的父子流转规则是「父票状态由子票派生」（子票有 Open ⇒ 父票 Open；有 In Progress/In Review ⇒ 父票 In Progress；全部 Closed ⇒ 父票 In Review）—— 这次推进子票会把父票**一起推走**，并在父票上留下自动流转评论。若不想牵动父票，请看该父票当前状态，或调整实例工作流规则（pi-onedev#158）。${degraded}`;
}

/** 父票方向告警文案（`#156` 评论 6102，逐字保留已交付口径）。 */
const DERIVATION_WARNING_TEXT =
	"本票有子票（Sub Issues）：实例的父子流转规则是「父票状态由子票派生」（子票有 Open ⇒ 父票 Open；有 In Progress/In Review ⇒ 父票 In Progress；全部 Closed ⇒ 父票 In Review）。本次手工设置的状态可能被覆盖：下次任一子票状态变化时会重新派生父票状态。要稳定改变父票状态，请改子票状态或调整实例工作流规则（pi-onedev#158）。";

/**
 * 从**一次** links 查询的结果里同时判出两个方向的告警（纯函数，零 HTTP / 零副作用）。
 *
 * `refs` 是**已经解析过**的父票引用（由 {@link fetchRelationWarnings} 补 1 次 GET 得到）；
 * 缺省的解析结果 ⇒ 文案退回 `internal id` 形态并声明降级。
 *
 * 返回对象**只在命中时携带对应键**（`{...}` 条件展开），故调用方用 `"parentWarning" in res`
 * 就能精确判定——这正是守卫断言的东西，否则"一律返告警"也能蒙过。
 */
export function relationWarningsFromLinks(
	links: readonly IssueLink[],
	internalId: number,
	refs: readonly ParentRef[] = []
): RelationWarnings {
	const { hasChild, parentIds } = relationEdges(links, internalId);
	if (parentIds.length === 0) {
		return hasChild ? { derivationWarning: DERIVATION_WARNING_TEXT } : {};
	}
	const byId = new Map(refs.map((r) => [r.id, r] as const));
	const ordered = parentIds.map((id) => byId.get(id) ?? { id });
	const unresolved = ordered.filter((r) => !usableNumber(r.number)).length;
	return {
		...(hasChild ? { derivationWarning: DERIVATION_WARNING_TEXT } : {}),
		parentWarning: parentWarningText(ordered, unresolved),
	};
}

/** 父票引用解析所需的上下文（全部可缺省 ⇒ 退化成裸 `#number`，绝不额外请求）。 */
export interface ParentRefContext {
	/** 本票项目路径：父票与子票**同项目**时给引用加 `path#` 前缀，避免跨项目歧义。 */
	projectPath?: string;
	/** 本票 projectId：判父票是否同项目的唯一依据（拿不到 ⇒ 不加前缀）。 */
	projectId?: number;
}

/**
 * 解析一个父票引用：`GET /issues/{id}` 取 `number`。失败 / 字段不可用 ⇒ 只回 `{ id }`
 * （**不抛**：这是提示不是守卫，流转必须照常返回）。
 */
async function resolveParentRef(
	cli: OneDevClient,
	id: number,
	ctx: ParentRefContext
): Promise<ParentRef> {
	const wire = await fetchIssueById(cli, id);
	if (!usableNumber(wire?.number)) return { id };
	const pid = wire?.projectId ?? wire?.project;
	const sameProject = pid !== undefined && ctx.projectId !== undefined && pid === ctx.projectId;
	return {
		id,
		number: wire.number,
		...(sameProject && ctx.projectPath ? { projectPath: ctx.projectPath } : {}),
	};
}

/**
 * 查询一次 links 并判出两个方向的告警；有父票时再为**每个**父票补 1 次 `GET /issues/{id}`
 * 取 web 引用（常态 1 个父票 ⇒ 预算 2 次）。links 失败由 `fetchIssueLinks` 降级成 `[]`
 * ⇒ 空对象（无告警、不失败）；父票 GET 失败 ⇒ `internal id` 形态 + 降级声明，同样不失败。
 *
 * **只在本次调用带 `targetState` 时调用**：带且无父票 ⇒ 1 次，带且有父票 ⇒ 2 次，不带 ⇒ 0。
 */
export async function fetchRelationWarnings(
	cli: OneDevClient,
	internalId: number,
	ctx: ParentRefContext = {}
): Promise<RelationWarnings> {
	const links = await fetchIssueLinks(cli, internalId);
	const { parentIds } = relationEdges(links, internalId);
	const refs = await Promise.all(parentIds.map((id) => resolveParentRef(cli, id, ctx)));
	return relationWarningsFromLinks(links, internalId, refs);
}
