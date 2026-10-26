/**
 * 语义化**依赖读**面（pi-onedev#91）：`view: blocked_by | blocking | all` + 每条边的
 * `direction` / `peerId` / `peerRef` / `peerState` / `open`。
 *
 * 从 `./links.ts` 拆出的理由：写面（add/remove）+ 引用解析 + 校验已经占满 `links.ts`
 * 的健康行宽（≤300），读面自带一台"对端真相"小引擎（项目路径记忆 + 实时 state），
 * 混在一个文件里会越过 300 行基准线。写面从这里 import 共用的方向原语。
 *
 * ---------------------------------------------------------------------------
 * 方向语义（#33 约定 + #86/#87 实测 + #97 opposite 名）
 * ---------------------------------------------------------------------------
 * source = blocker，target = blocked。
 *
 * `Blocks`(spec 3) 在 `#97` 之后有了 opposite 名 `Blocked By`，但
 * `GET /issues/{id}/links` 对一条边**两侧返回同一个 specId**（3）：`specId` 只说明
 * 「哪一类关系」，**不携带方向**。方向只能由 `sourceId === thisIssueId` **本地推导**
 * （出边 = 我阻塞别人）。因此本模块**从不**依赖服务端对称查询结果，也不得声称
 * "方向由服务端保证"。把 `view` 互换必须让守卫红（#85 形态：只有出边的票在
 * `blocked_by` 下不得出现）。
 */

import type { OneDevClient } from "./client.js";
import { resolveIssue } from "./issues.js";
import type { Issue, IssueLink } from "./types.js";

/** 实例 provision 的 `Blocks` spec id（两侧共用；方向不在 specId 上，见模块头）。 */
export const SPEC_BLOCKS = 3;
/** 判定 `open` 的终态集合（实例默认只有一个终态；`open` 是 `peerState` 的派生便利字段）。 */
const CLOSED_STATES = ["Closed"];

export type LinkRelation = "blocked_by" | "blocking";
export type LinkView = LinkRelation | "all";
export type LinkDirection = "incoming" | "outgoing";

/**
 * relation ⇔ 该边在「主体票」视角下的方向。
 * `blocked_by` 看入边（别人阻塞我），`blocking` 看出边（我阻塞别人）。
 */
export const RELATION_DIRECTION: Record<LinkRelation, LinkDirection> = {
	blocked_by: "incoming",
	blocking: "outgoing",
};

/** 一条边相对 `thisId` 的方向；自环（source===target）无方向 ⇒ null。 */
export function directionOf(link: IssueLink, thisId: number): LinkDirection | null {
	if (link.sourceId === thisId && link.targetId !== thisId) return "outgoing";
	if (link.targetId === thisId && link.sourceId !== thisId) return "incoming";
	return null;
}

/** 边的对端 id（方向的另一头）。 */
export function peerIdOf(link: IssueLink, direction: LinkDirection): number {
	return direction === "outgoing" ? link.targetId : link.sourceId;
}

/** relation 的 blocker/blocked 角色换算（subject=`source`，peer=`target`）。 */
export function rolesOf(
	relation: LinkRelation,
	srcId: number,
	tgtId: number
): { blockerId: number; blockedId: number } {
	return relation === "blocking"
		? { blockerId: srcId, blockedId: tgtId }
		: { blockerId: tgtId, blockedId: srcId };
}

/** projectId → path 的记忆（同一 client 内；项目路径不可变，故可安全复用）。 */
const projectPathCache = new WeakMap<OneDevClient, Map<number, string>>();

async function projectPathOf(cli: OneDevClient, projectId: number): Promise<string | undefined> {
	let cache = projectPathCache.get(cli);
	if (!cache) {
		cache = new Map();
		projectPathCache.set(cli, cache);
	}
	const hit = cache.get(projectId);
	if (hit !== undefined) return hit;
	try {
		const p = await cli.get<{ path?: string }>(`/projects/${projectId}`);
		if (typeof p?.path === "string" && p.path.length > 0) {
			cache.set(projectId, p.path);
			return p.path;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** 对端真相：`peerState` 是**实时**读到的（不缓存 state），`open` 只是它的派生字段。 */
async function peerInfoOf(
	cli: OneDevClient,
	peerId: number
): Promise<{ ref: string; state: string; open: boolean }> {
	try {
		const wire = await cli.get<Issue>(`/issues/${peerId}`);
		const pid = wire.projectId ?? wire.project;
		const path = pid === undefined ? undefined : await projectPathOf(cli, Number(pid));
		const ref = path ? `${path}#${wire.number}` : `projectId:${String(pid ?? "?")}#${wire.number}`;
		return { ref, state: String(wire.state), open: !CLOSED_STATES.includes(String(wire.state)) };
	} catch {
		// 对端不可读时**不猜**成 open：给出可检索的 id 形态并 fail-safe 成 open:false。
		return { ref: `id:${peerId}`, state: "Unknown", open: false };
	}
}

export interface LinkBrief extends IssueLink {
	/** 相对本票的方向；自环边无方向（写面守卫保证不会产生）。 */
	direction: LinkDirection | null;
	/** 对端工单 id（方向的另一头）。 */
	peerId: number | null;
	/** 对端引用：`projectPath#number`（不可解析时退化为 `id:N` / `projectId:N#number`）。 */
	peerRef: string;
	/** 对端**实时** state（与 `GET /issues/{id}` 对账）。 */
	peerState: string;
	/** `peerState` 是否非终态。 */
	open: boolean;
	hint: string;
}

/**
 * 列出关联边（`view` 默认 all）。
 *
 * - `all`：**不静默丢弃**任何 spec（未知 spec 原样带出，方向照算）；
 * - `blocked_by` / `blocking`：只留 spec 3 且方向匹配的边。
 *
 * 每条边的 `peerState` 走一次 `GET /issues/{id}`（与 `/links` 同一份实时真相），
 * 因此 N 条边 ⇒ N 次对端读；同一 client 上的 projectId→path 会记忆化。
 */
export async function listLinks(
	cli: OneDevClient,
	params: { ref: string; defaultProject?: string; view?: LinkView }
): Promise<LinkBrief[]> {
	const view: LinkView = params.view ?? "all";
	const wire = await resolveIssue(cli, params.ref, params.defaultProject);
	const links = await cli.get<IssueLink[]>(`/issues/${wire.id}/links`);
	if (!Array.isArray(links)) return [];

	const rows = links
		.map((l) => ({ link: l, direction: directionOf(l, wire.id) }))
		.filter((r): r is { link: IssueLink; direction: LinkDirection } => r.direction !== null)
		.filter(
			(r) =>
				view === "all" ||
				(r.link.specId === SPEC_BLOCKS && r.direction === RELATION_DIRECTION[view])
		);

	return Promise.all(
		rows.map(async ({ link, direction }) => {
			const peerId = peerIdOf(link, direction);
			const peer = await peerInfoOf(cli, peerId);
			return {
				...link,
				direction,
				peerId,
				peerRef: peer.ref,
				peerState: peer.state,
				open: peer.open,
				hint:
					direction === "outgoing"
						? `this issue is the SOURCE side of spec ${link.specId} (it blocks ${peer.ref})`
						: `this issue is the TARGET side of spec ${link.specId} (blocked by ${peer.ref})`,
			};
		})
	);
}
