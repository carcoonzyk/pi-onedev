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
 *    `parentWarning`（本票是 spec 1 的 **target** 侧），且必须**点名父票引用**。
 *
 * ---------------------------------------------------------------------------
 * 判据只此一份
 * ---------------------------------------------------------------------------
 * 方向性复用 `map-guard.ts` 的 `SPEC_SUB_ISSUES`（spec 1 = Sub Issues，source→target），
 * 不另写一套 spec 表：spec 1 边里本票作为 target 时它是**子票**（source 是父票），作为
 * source 时它是**父票**。spec 2(Related) 等其它边**两个方向都不是**父/子。
 *
 * 这是**提示不是守卫**：`fetchIssueLinks` 本就把失败降级成 `[]`，故 links 查不到 ⇒
 * 不告警也不失败，流转结果照常返回（代价是无法区分"没有关系边"与"查不到"，已由守卫钉死）。
 *
 * 请求预算：一次 `fetchRelationWarnings` 只发**一次** `GET /issues/{id}/links`，两个方向共用。
 */

import type { OneDevClient } from "../client.js";
import { SPEC_SUB_ISSUES, fetchIssueLinks } from "../map-guard.js";
import type { IssueLink } from "../types.js";

/** 命中才出现的两个键（无命中 ⇒ **键不存在**，不是空字符串）。 */
export interface RelationWarnings {
	/** 本票是**父票**（有子票）⇒ 手工设的状态可能被派生覆盖。 */
	derivationWarning?: string;
	/** 本票是**子票**（有父票）⇒ 本次推进会把父票一起推走。 */
	parentWarning?: string;
}

/** spec 1 边、本票为 **source** 侧 ⇒ 它是父票。 */
function isParentSide(link: IssueLink, internalId: number): boolean {
	return link?.specId === SPEC_SUB_ISSUES && link?.sourceId === internalId;
}

/** spec 1 边、本票为 **target** 侧 ⇒ 它是子票，`sourceId` 是它的父票（`sourceId !== 本票` 排除自指）。 */
function isChildSide(link: IssueLink, internalId: number): boolean {
	return (
		link?.specId === SPEC_SUB_ISSUES &&
		link?.targetId === internalId &&
		link?.sourceId !== internalId
	);
}

/**
 * 父票方向告警文案。**必须点名父票引用**：只说"小心父票"等于没说，调用方无从知道被牵动的
 * 是哪张票。这里的引用形态是 link 边里给出的 **internal id**——它是本次唯一零额外请求就能
 * 拿到的标识（父票的 number 只能再 GET 一次，预算不允许），故文案同时给出按 id 复核的路径。
 */
export function parentWarningText(parentIds: readonly number[]): string {
	const refs = parentIds.map((id) => `internal id ${id}`).join("、");
	return `本票是**子票**，它有父票：${refs}。实例的父子流转规则是「父票状态由子票派生」（子票有 Open ⇒ 父票 Open；有 In Progress/In Review ⇒ 父票 In Progress；全部 Closed ⇒ 父票 In Review）—— 这次推进子票会把父票**一起推走**，并在父票上留下自动流转评论。若不想牵动父票，先用该 internal id 核对它是哪张票（GET /issues/{id}，返回体里的 number 即 web 引用），或调整实例工作流规则（pi-onedev#158）。`;
}

/** 父票方向告警文案（`#156` 评论 6102，逐字保留已交付口径）。 */
const DERIVATION_WARNING_TEXT =
	"本票有子票（Sub Issues）：实例的父子流转规则是「父票状态由子票派生」（子票有 Open ⇒ 父票 Open；有 In Progress/In Review ⇒ 父票 In Progress；全部 Closed ⇒ 父票 In Review）。本次手工设置的状态可能被覆盖：下次任一子票状态变化时会重新派生父票状态。要稳定改变父票状态，请改子票状态或调整实例工作流规则（pi-onedev#158）。";

/**
 * 从**一次** links 查询的结果里同时判出两个方向的告警（纯函数，零 HTTP / 零副作用）。
 *
 * 返回对象**只在命中时携带对应键**（`{...}` 条件展开），故调用方用 `"parentWarning" in res`
 * 就能精确判定——这正是守卫断言的东西，否则"一律返告警"也能蒙过。
 */
export function relationWarningsFromLinks(
	links: readonly IssueLink[],
	internalId: number
): RelationWarnings {
	const parentIds: number[] = [];
	let hasChild = false;
	for (const link of links) {
		if (isParentSide(link, internalId)) hasChild = true;
		if (!isChildSide(link, internalId)) continue;
		if (!parentIds.includes(link.sourceId)) parentIds.push(link.sourceId);
	}
	return {
		...(hasChild ? { derivationWarning: DERIVATION_WARNING_TEXT } : {}),
		...(parentIds.length > 0 ? { parentWarning: parentWarningText(parentIds) } : {}),
	};
}

/**
 * 查询一次 links 并判出两个方向的告警。失败由 `fetchIssueLinks` 降级成 `[]` ⇒ 空对象
 * （无告警、不失败）。**只在本次调用带 `targetState` 时调用**：带 ⇒ +1 次 GET，不带 ⇒ 0。
 */
export async function fetchRelationWarnings(
	cli: OneDevClient,
	internalId: number
): Promise<RelationWarnings> {
	const links = await fetchIssueLinks(cli, internalId);
	return relationWarningsFromLinks(links, internalId);
}
