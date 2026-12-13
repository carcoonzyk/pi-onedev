/**
 * Issue **拓扑读面**：父子判定 / 单跳子票 / 真递归子树（pi-onedev#90）。
 *
 * ---------------------------------------------------------------------------
 * 为什么是「query 下推」而不是逐票 GET /links
 * ---------------------------------------------------------------------------
 * #90 事故形态：`tree:true` 的实现只做单跳却对外声明「递归提取全部子工单树」——
 * 契约谎报。要修的是**能力**，不是文案：真递归需要「一层的全部子票」这个原语。
 *
 * 两条通道都实测过（一手，2026-10-25 `www.onedev.test`）：
 *   - **子票**（本票主用）：`any "Parent Issue" matching ("Project" is P and "Number" is N)`
 *     —— 一次请求拿到整层（含 state/title/number），#96 已证；SWL 里 `Parent Issue`
 *     是 spec 1 的 opposite 侧，语义就是「该票的父是 P#N」。
 *   - **父票**：`any "Sub Issues" matching (同上)` —— 反向同一语法。实测
 *     `pi-onedev#90` → 命中 `pi-onedev#84`（恰好 1 条；spec 1 是 1:N，多父不可能）。
 *
 * 只用 DSL 的**名字**操作数：link spec 的数字 id 在 DSL 里不可用（#84 已记录无
 * link-spec 枚举端点）。名字常量与 `ready-query.ts` 共用同一处，避免两处漂移。
 *
 * 递归有 `MAX_SUB_ISSUE_NODES` 熔断：超限**必须**回 `truncated:true`，禁止静默截断
 * （静默截断的读接口会让 agent 拿半棵树当整棵树用，正是本票要消灭的形态）。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import { qv } from "../format.js";
import type { Issue } from "../types.js";
import { SUB_ISSUES_LINK_NAME } from "./ready-query.js";
import { pathOfProjectId } from "./ref.js";

/** 单次子树展开的节点上限（熔断线）。超限 ⇒ `truncated:true`，绝不静默少给。 */
const MAX_SUB_ISSUE_NODES = 100;

/** 一层的节点（`children` 只在递归展开时出现）。 */
interface TopoNode {
	/** 规范引用 `projectPath#number`。 */
	ref: string;
	id: number;
	number: number;
	state: string;
	title: string;
	children?: TopoNode[];
}

export interface SubIssueTree {
	subIssues: TopoNode[];
	/**
	 * 实际返回的节点数（不含根）。
	 *
	 * `#112`：字段名从 `total` 改成 `returned` —— 它本来就是"返回条数"，叫 `total` 会让调用方
	 * 误以为"一共有几条"（正是本票要治的冒充）。本面是**节点预算型**截断（`MAX_SUB_ISSUE_NODES`），
	 * 不是 offset 分页，因此**不给** `nextOffset`（给了也无法续读，那是另一个谎）。
	 */
	returned: number;
	/** 请求的深度：正整数层数，或 `"all"`（真递归）。 */
	depth: number | "all";
	/** 实际触达的最大层号（无子票时 0）。 */
	maxDepthReached: number;
	/** 节点预算被耗尽 ⇒ true（**不静默截断**）。 */
	truncated: boolean;
	/** 本次使用的熔断线（回给调用方，避免「为什么只有 100 个」变成猜谜）。 */
	maxNodes: number;
	/** 因数据成环/重复而被跳过的节点数（恒有该字段：非 0 即数据异常，不静默吞掉）。 */
	cycles: number;
}

/** 拓扑作用域：一张票的定位（项目路径 + 项目 id + 项目内编号）。 */
export interface TopoScope {
	projectPath: string;
	projectId?: number;
	number: number;
}

/** `"Project" is P and "Number" is N` —— DSL 里唯一合法的锚点形态（`path#N` 是 406）。 */
function anchor(scope: { projectPath: string; number: number }): string {
	return `"Project" is ${qv(scope.projectPath)} and "Number" is ${qv(String(scope.number))}`;
}

/**
 * ⚠️ [存量债务，已挂账 pi-onedev#226] 下面 `childQuery` 复用的 {@link anchor} 是
 * `issues/ready-query.ts` 的 `parentAnchorClause` **之外的第二份生产者**：两者字节可等价，
 * 但不在同一条读路径上（前沿面一份、读路径面一份），改一处不会连带另一处。
 * 本票（pi-onedev#221 收口）**只登记不动逻辑**；合流（消费 `parentAnchorClause` 或断言等价）
 * 与「census 域扩到全仓 grep 域」的守卫见 pi-onedev#226。
 */
/** 直接子票的 query：候选票的 `Parent Issue` 侧匹配 P#N。 */
function childQuery(scope: { projectPath: string; number: number }): string {
	return `any "Parent Issue" matching (${anchor(scope)})`;
}

/** 父票的 query：候选票的 `Sub Issues` 侧匹配 P#N（反向同一语法）。 */
function parentQuery(scope: { projectPath: string; number: number }): string {
	return `any ${qv(SUB_ISSUES_LINK_NAME)} matching (${anchor(scope)})`;
}

async function queryIssues(cli: OneDevClient, query: string, limit: number): Promise<Issue[]> {
	try {
		return await cli.getPaged<Issue>("/issues", { query }, limit);
	} catch (err) {
		const status = (err as { status?: number })?.status;
		throw new OneDevError(
			`拓扑查询失败（query=${query}）：${err instanceof Error ? err.message : String(err)}`,
			status,
			true,
			{ code: "UPSTREAM" }
		);
	}
}

/** 一张票的直接子票（一层，已带 state/title/number）。 */
export async function directChildren(
	cli: OneDevClient,
	scope: { projectPath: string; number: number },
	limit: number = MAX_SUB_ISSUE_NODES
): Promise<Issue[]> {
	return queryIssues(cli, childQuery(scope), limit);
}

/** 一张票的父票；根票返回 `null`（不是 undefined，也不是抛错）。 */
export async function findParent(
	cli: OneDevClient,
	scope: { projectPath: string; number: number }
): Promise<Issue | null> {
	const rows = await queryIssues(cli, parentQuery(scope), 5);
	return rows.find((r) => r.number !== scope.number) ?? null;
}

/** 子票完成度：`{total, completed}`；`completed` 以配置的终态名为准（大小写不敏感）。 */
export interface SubIssuesSummary {
	total: number;
	completed: number;
}

export function summarize(
	children: readonly Pick<Issue, "state">[],
	closedStates: readonly string[]
): SubIssuesSummary {
	const closed = new Set(closedStates.map((s) => s.trim().toLowerCase()));
	return {
		total: children.length,
		completed: children.filter((c) => closed.has((c.state ?? "").trim().toLowerCase())).length,
	};
}

/** 子票节点的规范 ref：跨项目子票按各自项目解析，同项目直接复用父的项目路径。 */
async function refOf(cli: OneDevClient, row: Issue, scope: TopoScope): Promise<TopoScope> {
	const pid = row.projectId ?? row.project;
	const projectId = pid === undefined ? undefined : Number(pid);
	if (projectId === undefined || projectId === scope.projectId)
		return { projectPath: scope.projectPath, projectId: scope.projectId, number: row.number };
	const path = (await pathOfProjectId(cli, projectId)) ?? scope.projectPath;
	return { projectPath: path, projectId, number: row.number };
}

interface WalkState {
	used: number;
	maxDepth: number;
	truncated: boolean;
	/** 已展开/已收录的 internal id：spec 1 数据本应无环，但读接口不能靠"本应"活着。 */
	visited: Set<number>;
	cycles: number;
}

async function expand(
	cli: OneDevClient,
	scope: TopoScope,
	level: number,
	depth: number | "all",
	state: WalkState,
	maxNodes: number
): Promise<TopoNode[]> {
	// 多取一条：只要能拿到 `remaining + 1` 条，就**证明**这一层还有兄弟没被收进来
	// ⇒ 可以诚实地置 `truncated:true`，而不是靠「刚好取满」去猜（猜错就是静默截断）。
	const remaining = Math.max(0, maxNodes - state.used);
	const rows = await directChildren(cli, scope, Math.max(1, remaining + 1));
	if (rows.length === 0) return [];
	state.maxDepth = Math.max(state.maxDepth, level);
	if (rows.length > remaining) state.truncated = true;
	const nodes: TopoNode[] = [];
	for (const row of rows.slice(0, remaining)) {
		if (state.visited.has(row.id)) {
			// 数据成环（或同一票被重复挂载）：跳过并**计数**，不让递归把预算烧穿。
			// 重复节点不占节点预算（它不是新节点），但会以 `cycles` 显式回给调用方。
			state.cycles += 1;
			continue;
		}
		state.visited.add(row.id);
		state.used += 1;
		const nodeScope = await refOf(cli, row, scope);
		const node: TopoNode = {
			ref: `${nodeScope.projectPath}#${row.number}`,
			id: row.id,
			number: row.number,
			state: row.state,
			title: row.title,
		};
		nodes.push(node);
		const deeper = depth === "all" || level < depth;
		if (deeper) {
			const kids = await expand(cli, nodeScope, level + 1, depth, state, maxNodes);
			if (kids.length > 0) node.children = kids;
		}
	}
	return nodes;
}

/**
 * 真递归子树。`depth` 是**层数**（1 = 只取直接子票），`"all"` = 递归到底（受熔断线约束）。
 * 深度限制不是截断（那是调用方明确要求的范围）；只有节点预算耗尽才算 `truncated`。
 */
export async function buildSubIssueTree(
	cli: OneDevClient,
	root: TopoScope,
	opts: { depth: number | "all"; maxNodes?: number }
): Promise<SubIssueTree> {
	const maxNodes = opts.maxNodes ?? MAX_SUB_ISSUE_NODES;
	if (maxNodes < 1) throw new OneDevError(`maxNodes 必须 >= 1（实际 ${maxNodes}）`);
	const state: WalkState = {
		used: 0,
		maxDepth: 0,
		truncated: false,
		visited: new Set<number>(),
		cycles: 0,
	};
	const subIssues = await expand(cli, root, 1, opts.depth, state, maxNodes);
	return {
		subIssues,
		returned: state.used,
		depth: opts.depth,
		maxDepthReached: state.maxDepth,
		truncated: state.truncated,
		maxNodes,
		cycles: state.cycles,
	};
}
