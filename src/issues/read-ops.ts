/**
 * Issue **统一读操作面**（pi-onedev#90）：`method` 枚举 + 层级速判。
 *
 * ---------------------------------------------------------------------------
 * 存在理由（三条一手代码事实，见 #90 票面）
 * ---------------------------------------------------------------------------
 * 1. 旧 `get` 只有 brief（**无正文**）与 `verbose`（全量 wire，40+ 字段）两档；
 * 2. 旧 `tree:true` 的实现只做单跳，工具描述却写「递归提取全部子工单树」——**契约谎报**；
 * 3. 读一张票无法判断它在拓扑中的位置（有没有爹）。
 *
 * 本模块把「读一张票」收敛成一个**方法枚举**（对齐 github-mcp-server 的 `issue_read`）：
 *   - `get`           单票 + `has_parent` / `has_children` / `sub_issues_summary`
 *   - `get_comments`  评论窗口（复用 `comments.ts` 的既有窗口实现，**同一份代码**）
 *   - `get_sub_issues` 子票树（`depth` 默认 1；`"all"` 真递归 + 熔断）
 *   - `get_parent`    父票（根票回 `has_parent:false` + `parent:null`）
 *   - `get_fields`    字段值（本实例字段池全集）
 *
 * 拓扑通道与熔断语义在 ./topology.ts；评论窗口在 ../comments.ts。这里只做编队，
 * 不重复实现任何一条读取通道。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import { listComments } from "../comments.js";
import { briefIssue, normalizeProjectPath, parseIssueRef } from "../format.js";
import { listLinks } from "../links.js";
import { analyzeAndFix } from "../text-hygiene.js";
import type { Issue } from "../types.js";
import { type Family, type ProjectionExtras, projectIssue, resolveFamilies } from "./project.js";
import { getIssue, issueOpBrief } from "./read.js";
import { pathOfProjectId, resolveIssue } from "./ref.js";
import {
	type SubIssueTree,
	type SubIssuesSummary,
	type TopoScope,
	buildSubIssueTree,
	directChildren,
	findParent,
	summarize,
} from "./topology.js";

/** 读方法枚举（工具面 `method` 参数的唯一真相源）。 */
export const READ_METHODS = [
	"get",
	"get_comments",
	"get_sub_issues",
	"get_parent",
	"get_fields",
] as const;
export type ReadMethod = (typeof READ_METHODS)[number];

export interface ReadParams {
	ref: string;
	project?: string;
	method: ReadMethod;
	/** `get_sub_issues` 的深度：正整数层数，或 `"all"`（真递归 + 熔断）。 */
	depth?: number | "all";
	/** `get_comments` 的窗口大小（默认 50，客户端上限 200）。 */
	limit?: number;
	/** `get_comments` 的窗口起点。 */
	offset?: number;
	/** 全量 wire（旧档位）；#94 起改为 `include:["all"]` 的语法糖。 */
	verbose?: boolean;
	/** `get` 的字段族白名单（#94）。 */
	include?: string[];
	/** `get` 在默认集上减的字段族（#94）。 */
	exclude?: string[];
	/** 终态名（配置 `closedStates`），`sub_issues_summary.completed` 的判据。 */
	closedStates: readonly string[];
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/**
 * 读方法归一：`tree:true` 是**已废弃的等价别名**，落回 `get_sub_issues`（+ 默认 `depth:"all"`）。
 *
 * 不允许两套实现（#90 轴 4）：别名只做**入参归一**，真正的读取全部走同一条
 * `buildSubIssueTree`；`tree` 与一个不等价的 `method` 同传时报错，而不是静默择一。
 */
export function resolveReadMethod(
	method: ReadMethod | undefined,
	tree: boolean | undefined
): ReadMethod {
	if (!tree) return method ?? "get";
	if (method !== undefined && method !== "get_sub_issues")
		throw validation(
			`tree:true 是 method:"get_sub_issues" 的别名，与 method:${JSON.stringify(method)} 不能同传（未发出任何请求）`,
			'二者选一：要么只传 tree:true（等价于 method:"get_sub_issues" + depth:"all"），要么改用 method + depth'
		);
	return "get_sub_issues";
}

/** 深度入参归一：正整数层数或 `"all"`；其余一律响亮报错（不静默钳制）。 */
function resolveDepth(depth: number | "all" | undefined): number | "all" | undefined {
	if (depth === undefined) return undefined;
	if (depth === "all") return "all";
	if (Number.isInteger(depth) && depth >= 1) return depth;
	throw validation(
		`depth 只接受 >=1 的整数或 "all"（实际 ${JSON.stringify(depth)}）`,
		'depth=1 只取直接子票；depth="all" 递归到底（受 MAX_SUB_ISSUE_NODES 熔断，超限回 truncated:true）'
	);
}

/** 项目 id 归一：wire 上 `project` 与 `projectId` 是同一事实的两个别名。 */
function projectIdOf(wire: Pick<Issue, "projectId" | "project">): number | undefined {
	const pid = wire.projectId ?? wire.project;
	return pid === undefined ? undefined : Number(pid);
}

async function projectPathOf(
	cli: OneDevClient,
	wire: Pick<Issue, "projectId" | "project">,
	fallback: string
): Promise<string> {
	const pid = projectIdOf(wire);
	if (pid === undefined) return fallback;
	return (await pathOfProjectId(cli, pid)) ?? fallback;
}

/**
 * 拓扑作用域：显式 ref 里的项目 > `project` 参数 > 由 wire 的 projectId 反查。
 * 三者都拿不到 ⇒ 响亮报错（拓扑查询的锚点必须是完整项目路径，`#N` 在 DSL 里是 406）。
 */
async function scopeOf(
	cli: OneDevClient,
	wire: { projectId?: number; project?: number; number: number },
	params: { ref: string; project?: string }
): Promise<TopoScope> {
	const explicit = parseIssueRef(params.ref).projectPath;
	const given = params.project?.trim();
	const pid = wire.projectId ?? wire.project;
	const resolved =
		explicit ??
		(given ? normalizeProjectPath(given) : undefined) ??
		(pid !== undefined ? await pathOfProjectId(cli, Number(pid)) : undefined);
	if (!resolved)
		throw validation(
			"无法确定工单所属项目（拓扑查询需要完整项目路径作锚点）",
			'请给 project（完整路径）或在 ref 里带项目前缀（如 "pi-onedev#90"）'
		);
	return {
		projectPath: resolved,
		projectId: pid === undefined ? undefined : Number(pid),
		number: wire.number,
	};
}

/** 单票拓扑速判：`has_parent` / `has_children` / `sub_issues_summary`。 */
interface TopologyFlags {
	has_parent: boolean;
	has_children: boolean;
	sub_issues_summary: SubIssuesSummary;
}

async function topologyFlags(
	cli: OneDevClient,
	scope: TopoScope,
	closedStates: readonly string[]
): Promise<TopologyFlags> {
	// 完成度必须准确：不做无声上限（`Infinity` = 取全量分页），否则 total/completed
	// 会在大图上静默少算 —— 那比不返回更坏。
	const [parent, children] = await Promise.all([
		findParent(cli, scope),
		directChildren(cli, scope, Number.POSITIVE_INFINITY),
	]);
	return {
		has_parent: parent !== null,
		has_children: children.length > 0,
		sub_issues_summary: summarize(children, closedStates),
	};
}

function json(payload: unknown): string {
	return JSON.stringify(payload, null, 2);
}

/**
 * 预取字段族所需的额外数据：**没被 include 的族一律不发请求** —— 裁剪直接省 HTTP，
 * 而不是"先全拿再删 key"。任何一族缺席时 `projectIssue` 会落成空值，绝不静默透出 wire。
 */
async function projectionExtras(
	cli: OneDevClient,
	full: Awaited<ReturnType<typeof getIssue>>,
	params: ReadParams,
	families: readonly Family[],
	depth: number | "all" | undefined
): Promise<ProjectionExtras> {
	const extras: ProjectionExtras = {};
	if (families.includes("fields")) extras.fields = full.fields;
	if (families.includes("comments")) {
		const window = await listComments(cli, {
			ref: params.ref,
			limit: params.limit,
			offset: params.offset,
			defaultProject: params.project,
		});
		extras.comments = window.comments;
	}
	if (families.includes("links"))
		extras.links = await listLinks(cli, { ref: params.ref, defaultProject: params.project });
	if (families.includes("tree"))
		extras.tree = await buildSubIssueTree(cli, await scopeOf(cli, full, params), {
			depth: depth ?? "all",
		});
	if (families.includes("hygiene"))
		extras.hygiene = analyzeAndFix(
			typeof full.description === "string" ? full.description : ""
		).notices;
	return extras;
}

/** 执行一次读操作，返回工具层原样输出的 JSON 文本。 */
export async function issueRead(cli: OneDevClient, params: ReadParams): Promise<string> {
	// 入参校验在任何 HTTP 之前完成（与 #92 的前置校验纪律一致：不允许先发请求再报参数错）。
	const depth = resolveDepth(params.depth);
	if (!READ_METHODS.includes(params.method))
		throw validation(
			`未知读 method ${JSON.stringify(params.method)}`,
			`合法值：${READ_METHODS.join(" | ")}`
		);
	switch (params.method) {
		case "get_fields": {
			const wire = await getIssue(cli, params.ref, params.project);
			const op = await issueOpBrief(cli, wire, { projectPath: params.project });
			return json({ ref: op.ref, number: op.number, id: op.id, fields: wire.fields });
		}
		case "get_comments": {
			return json(
				await listComments(cli, {
					ref: params.ref,
					limit: params.limit,
					offset: params.offset,
					defaultProject: params.project,
				})
			);
		}
		case "get_parent": {
			const wire = await resolveIssue(cli, params.ref, params.project);
			const op = await issueOpBrief(cli, wire, { projectPath: params.project });
			const scope = await scopeOf(cli, wire, params);
			const parent = await findParent(cli, scope);
			return json({
				ref: op.ref,
				number: op.number,
				has_parent: parent !== null,
				parent:
					parent === null
						? null
						: {
								// 父票可能跨项目：按父票自己的 projectId 解析，不沿用子票的项目前缀。
								ref: `${await projectPathOf(cli, parent, scope.projectPath)}#${parent.number}`,
								number: parent.number,
								id: parent.id,
								state: parent.state,
								title: parent.title,
							},
			});
		}
		case "get_sub_issues": {
			const wire = await resolveIssue(cli, params.ref, params.project);
			const op = await issueOpBrief(cli, wire, { projectPath: params.project });
			const tree: SubIssueTree = await buildSubIssueTree(cli, await scopeOf(cli, wire, params), {
				depth: depth ?? 1,
			});
			return json({ ref: op.ref, number: op.number, id: op.id, ...tree });
		}
		case "get": {
			// 字段族归一在任何 HTTP 之前完成（未知名/互斥组合 ⇒ VALIDATION，零请求）。
			const families = resolveFamilies({
				include: params.include,
				exclude: params.exclude,
				verbose: params.verbose,
			});
			const full = await getIssue(cli, params.ref, params.project);
			const brief = briefIssue(full, { project: params.project });
			const op = await issueOpBrief(cli, full, { projectPath: params.project });
			const flags = await topologyFlags(cli, await scopeOf(cli, full, params), params.closedStates);
			const extras = await projectionExtras(cli, full, params, families, depth);
			return json(
				projectIssue({
					// 展开成匿名对象字面量类型 ⇒ 可直接当 key-value 源读，无需类型断言。
					wire: { ...full },
					brief,
					op,
					flags,
					families,
					extras,
				})
			);
		}
		default:
			// 运行时不可能到达（`ReadMethod` 是闭合联合），但外部若绕过 typebox 直调
			// 就可能塞进任意字符串 —— fail-closed，不静默退化成 `get`。
			throw validation(
				`未知读 method ${JSON.stringify(params.method)}`,
				`合法值：${READ_METHODS.join(" | ")}`
			);
	}
}
