/**
 * 读输出的**裁剪投影面**：`include` / `exclude` 字段族（pi-onedev#94）。
 *
 * ---------------------------------------------------------------------------
 * 存在理由（#94 票面的一手事实）
 * ---------------------------------------------------------------------------
 * 旧 `get` 只有两档：`verbose:false` = brief（**无正文**，读地图读不到内容）、
 * `verbose:true` = 全量 wire（uuid / numberScopeId / movedToId / 12 个计数… 40+ 字段）。
 * 读一张 18k 正文的地图没有任何中间档 —— 不是"省 token 的偏好"，而是每次读要么
 * 读不到、要么读爆上下文。
 *
 * ## 契约
 * - `include?: string[]`：字段族**白名单**（`description` / `fields` / `counts` /
 *   `comments` / `links` / `tree` / `hygiene`，以及 `all`）。
 * - `exclude?: string[]`：在**默认集**上减（同样吃 `all`）。
 * - `verbose:true`：`include:["all"]` 的**语法糖** —— 只做入参归一，投影只有一条代码路径
 *   （不允许两套实现）。
 * - 未知名一律**响亮报错并列出合法值**（静默忽略会让调用方以为裁剪生效了）。
 * - `include` / `exclude` / `verbose` 三者互斥：`include:[]` 与"没传"语义相反，
 *   静默择一就是猜意图，故 fail-fast。
 *
 * ## 投影是**白名单**，不是"全量减去几个 key"
 * `uuid` / `numberScopeId` / `movedToId` 这些字段**从不出现在任何档位**里：投影只能
 * 通过 {@link MINIMAL_KEYS} 与各字段族的显式 key 列表产出，因此"泄漏 wire 内部字段"
 * 这类回归在结构上不可能，而不是靠某条 `toBeUndefined()` 断言去追。
 */

import { OneDevError } from "../client.js";
import type { CommentBrief } from "../format.js";
import type { LinkBrief } from "../links.js";
import type { IssueBrief, OpBrief } from "../types.js";
import type { SubIssueTree } from "./topology.js";

/**
 * 最小集（恒在，任何档位都带着）：身份 + 拓扑速判。
 *
 * 🔴 pi-onedev#216（判据 = #206 resolution 13562 §1）：`assignees` **已从最小集删除**。
 * 它过去是顶层镜像且**恒为 null**（`briefIssue` 在 get 路径上没有传认领人），而
 * 认领人的唯一事实源是字段面 `fields.Assignees`。同一事实两处表示、其中一处永远不可信
 * 会直接诱发错误动作（模型读到 `null` 以为无人认领，去 `claim` 撞 `already-yours`）。
 */
export const MINIMAL_KEYS = [
	"ref",
	"number",
	"id",
	"project",
	"title",
	"state",
	"submitDate",
	"urlHint",
	"webUrl",
	"oneLiner",
	// #66：密级是**身份级**信息（读一张票必须一眼看出它是不是机密），故恒在最小集里。
	"confidential",
	"has_parent",
	"has_children",
	"sub_issues_summary",
] as const;

/**
 * `counts` 字段族：OneDev issue wire 上的**全部 12 个数字计数器**。
 * 精确计数本身就是判据（#94 轴 3「12 个计数全部消失」）——改这张表必须红一次。
 */
export const COUNT_KEYS = [
	"commentCount",
	"voteCount",
	"thumbsUpCount",
	"thumbsDownCount",
	"smileCount",
	"tadaCount",
	"confusedCount",
	"heartCount",
	"eyesCount",
	"tickCount",
	"progress",
	"descriptionRevisionCount",
] as const;

/** 合法字段族（`all` 之外的唯一真相源）。 */
export const FAMILIES = [
	"description",
	"fields",
	"counts",
	"comments",
	"links",
	"tree",
	"hygiene",
] as const;
export type Family = (typeof FAMILIES)[number];

/** `include:["all"]` 与 `verbose:true` 的展开目标。 */
const ALL_FAMILIES = "all";

/** 默认集：正文/评论/链接/子树不默认展开（那才是"省上下文"的意义），但字段与计数在。 */
const DEFAULT_FAMILIES: readonly Family[] = ["fields", "counts"];

/**
 * 合法值枚举同时出现在 **message 与 hint** 里：ticket #94 轴 4 的判据是"报错文案含
 * 合法值枚举"——把枚举只放进 hint 会让只读 message 的调用方（与只断言 message 的守卫）
 * 看不到该枚举，等于把可发现性降级。
 */
function invalid(message: string, hint: string): OneDevError {
	return new OneDevError(`${message}（合法值：${LEGAL_VALUES}）`, undefined, true, {
		code: "VALIDATION",
		hint,
	});
}

const LEGAL_VALUES = `${FAMILIES.join(" | ")} | ${ALL_FAMILIES}`;

function assertKnown(values: readonly string[], knob: "include" | "exclude"): Family[] {
	const out: Family[] = [];
	for (const v of values) {
		if (typeof v !== "string")
			throw invalid(`${knob} 只接受字符串数组（实际含 ${JSON.stringify(v)}）`, LEGAL_VALUES);
		const norm = v.trim();
		if (norm === ALL_FAMILIES) {
			out.push(...FAMILIES);
			continue;
		}
		if (!(FAMILIES as readonly string[]).includes(norm))
			throw invalid(`${knob} 含未知字段族 ${JSON.stringify(v)}`, LEGAL_VALUES);
		out.push(norm as Family);
	}
	return out;
}

/**
 * 入参归一 → 生效的字段族列表（顺序稳定，去重）。
 * 所有校验都在任何 HTTP 之前完成（与 #92 的前置校验纪律一致）。
 */
export function resolveFamilies(opts: {
	include?: string[];
	exclude?: string[];
	verbose?: boolean;
}): Family[] {
	if (opts.include !== undefined && opts.exclude !== undefined)
		throw invalid(
			"include 与 exclude 不能同传（未发出任何请求）",
			"白名单用 include；在默认集上减用 exclude —— 一个参数槽只允许一个真相源"
		);
	if (opts.verbose === true && (opts.include !== undefined || opts.exclude !== undefined))
		throw invalid(
			`verbose:true 是 include:["${ALL_FAMILIES}"] 的语法糖，不能与 include/exclude 同传（未发出任何请求）`,
			'要挑字段用 include:["description","fields"]；要全量用 verbose:true 或 include:["all"]'
		);

	let chosen: readonly Family[];
	if (opts.verbose === true) chosen = FAMILIES;
	else if (opts.include !== undefined) chosen = assertKnown(opts.include, "include");
	else if (opts.exclude !== undefined) {
		const drop = new Set(assertKnown(opts.exclude, "exclude"));
		chosen = DEFAULT_FAMILIES.filter((f) => !drop.has(f));
	} else chosen = DEFAULT_FAMILIES;

	return FAMILIES.filter((f) => chosen.includes(f));
}

/** 各字段族需要调用方预取的**额外**数据（不预取即不请求，裁剪直接省 HTTP）。 */
export interface ProjectionExtras {
	fields?: Record<string, unknown>;
	comments?: CommentBrief[];
	links?: LinkBrief[];
	tree?: SubIssueTree;
	hygiene?: string[];
}

export interface ProjectionInput {
	/** 全量 wire 工单（只作为白名单取值的来源，绝不整体透出）。 */
	wire: Record<string, unknown>;
	brief: IssueBrief;
	op: OpBrief;
	/** #90 的拓扑速判：读一张票必须知道它在拓扑中的位置。 */
	flags: {
		has_parent: boolean;
		has_children: boolean;
		sub_issues_summary: { total: number; completed: number };
	};
	families: readonly Family[];
	extras?: ProjectionExtras;
}

/** 按字段族投影出一份**只含白名单 key** 的读输出。 */
export function projectIssue(input: ProjectionInput): Record<string, unknown> {
	const { brief, op, flags, wire } = input;
	const extras = input.extras ?? {};
	const out: Record<string, unknown> = {
		ref: op.ref,
		number: op.number,
		id: op.id,
		project: brief.project,
		title: op.title ?? brief.title,
		state: op.state ?? brief.state,
		// pi-onedev#216：认领人**只**从 `fields.Assignees` 读（顶层镜像已删除，见 MINIMAL_KEYS 注释）。
		submitDate: brief.submitDate,
		urlHint: op.urlHint,
		webUrl: op.webUrl,
		oneLiner: op.oneLiner,
		confidential: wire.confidential === true,
		has_parent: flags.has_parent,
		has_children: flags.has_children,
		sub_issues_summary: flags.sub_issues_summary,
	};

	for (const family of input.families) {
		switch (family) {
			case "description":
				out.description = typeof wire.description === "string" ? wire.description : null;
				break;
			case "fields":
				out.fields = extras.fields ?? {};
				break;
			case "counts":
				for (const k of COUNT_KEYS) if (k in wire) out[k] = wire[k];
				break;
			case "comments":
				out.comments = extras.comments ?? [];
				break;
			case "links":
				out.links = extras.links ?? [];
				break;
			case "tree":
				// 单一 key：整棵树连同 `truncated` / `depth` 一起给，避免"只给 subIssues 而丢掉截断记号"的静默形态。
				out.sub_issues_tree = extras.tree ?? null;
				break;
			case "hygiene":
				out.hygiene = extras.hygiene ?? [];
				break;
		}
	}
	return out;
}
