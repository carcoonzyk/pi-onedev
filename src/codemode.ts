/**
 * **内部批量模块**（pi-onedev#218 / 决策 #13558 §6）：`onedev_issue` 三条批量路径的唯一实现。
 *
 * ---------------------------------------------------------------------------
 * 病史：这个名字曾经是一条**承诺**，而不是一条可达路径
 * ---------------------------------------------------------------------------
 * 旧头注称它为「Codemode 沙箱编排引擎与高阶 SDK」，暗示沙箱里能用一键编排方法。实装事实
 * 相反：`src/index.ts` 只 `export default register`，`src/**` 没有一处 import 它，golden /
 * 声明面 / SKILL 都没有它的入口 —— 它是**不可达的那一套**，而 `onedev_issue` 自带另一套
 * （子票循环 / 单跳树 / 批量关单接线）。两套实现、只有一套可达，正是本票要消灭的形态。
 *
 * 合并方向由**能力**决定，不由名字决定：
 *   - 子票树：issue 侧是真递归 + 节点预算 + 成环计数（`issues/topology.ts`），本模块旧实现
 *     只做单跳 ⇒ 保留强实现，本模块改为**委托**（于是 `getTree` 与
 *     `issue.get(method:"get_sub_issues")` 逐字节同一份输出，等价性由守卫对拍）；
 *   - 批量关单：唯一实现一直是 `issues/transition.ts` 的批量关单（单条失败隔离 + Map Guard），
 *     本模块只负责**接线**（把工具层已解析好的候选集 / 字段原样递下去）；
 *   - 子票派生：本模块是唯一实现（`tools/issue-create.ts` 里的同名循环随本票删除）。
 *
 * 声明面：**不进**（无 golden 条目、无工具注册、不是第二条可达入口）。本模块只被
 * `tools/issue.ts` 与守卫 import。
 *
 * 取消（pi-onedev#175）：三个函数各自把调用方的 `signal` 包进客户端视图，于是"工具层已绑定
 * 信号"与"库级调用方显式传信号"两条路都贯通到底；删掉任一处接线，取消守卫即红。
 */
import type { OneDevClient } from "./client.js";
import { type ErrorCode, batchItemError, classifyErrorCode } from "./errors.js";
import { createIssue } from "./issues/create.js";
import { issueRead } from "./issues/read-ops.js";
import { getIssue, issueOpBrief } from "./issues/read.js";
import { type CloseBatchResult, closeIssue, stateCandidateNames } from "./issues/transition.js";
import { addLink } from "./links.js";
import * as projectsOps from "./projects.js";
import { withCallSignal } from "./runtime/call-scope.js";
import { stateConfig } from "./tool-runtime.js";

export interface DecomposeTask {
	title: string;
	description?: string;
}

export interface DecomposeOptions {
	defaultProject?: string;
	/**
	 * 已解析的父票上下文（`create` 建完就在手上）：给了就**不再重解析**
	 * （省 3 次 GET，与改前的请求序列同形）。
	 */
	parent?: { ref: string; projectId: number; projectPath: string };
}

export interface DecomposeResult {
	parentRef: string;
	subIssues: Array<{ ref: string; title: string }>;
	/** 空数组 = 全成功；非空 = 部分失败**不外泄**（父票已建成是既成事实）。`code` 与工具错误信封同源。 */
	failures: Array<{ title: string; code?: ErrorCode; message: string }>;
}

async function resolveParent(
	cli: OneDevClient,
	parentRef: string,
	defaultProject?: string
): Promise<{ ref: string; projectId: number; projectPath: string }> {
	const wire = await getIssue(cli, parentRef, defaultProject);
	const pid = wire.projectId ?? wire.project;
	if (pid === undefined) throw new Error(`Issue ${parentRef} missing projectId`);
	const proj = await projectsOps.resolveProject(cli, pid);
	const brief = await issueOpBrief(cli, wire, { projectPath: proj.path });
	return { ref: brief.ref, projectId: proj.id, projectPath: proj.path };
}

/**
 * 一键为父工单批量派生并挂载子工单（Spec 1: Sub Issues）。
 *
 * 部分失败的语义与建单路径改前**逐项等价**：单条失败不掀翻整批（父票已建成），成功条目
 * 照常进入 `subIssues`；差别只有一处 —— 失败事实不再只躺在 stderr 上，而是进 `failures[]`。
 */
export async function decompose(
	cli: OneDevClient,
	parentRef: string,
	subTasks: DecomposeTask[],
	opts: DecomposeOptions = {},
	signal?: AbortSignal
): Promise<DecomposeResult> {
	const scoped = withCallSignal(cli, signal);
	const parent = opts.parent ?? (await resolveParent(scoped, parentRef, opts.defaultProject));
	const subIssues: Array<{ ref: string; title: string }> = [];
	const failures: DecomposeResult["failures"] = [];
	for (const task of subTasks) {
		try {
			const created = await createIssue(scoped, {
				projectId: parent.projectId,
				title: task.title,
				description: task.description,
			});
			const subRef = `${parent.projectPath}#${created.number}`;
			await addLink(scoped, {
				source: parent.ref,
				target: subRef,
				specId: 1,
				defaultProject: parent.projectPath,
			});
			subIssues.push({ ref: subRef, title: task.title });
		} catch (err) {
			failures.push({
				title: task.title,
				code: classifyErrorCode(err),
				message: batchItemError(err),
			});
			console.warn(`[onedev_issue] Failed to create sub-issue ${task.title}:`, err);
		}
	}
	return { parentRef: parent.ref, subIssues, failures };
}

export interface TreeOptions {
	defaultProject?: string;
	/** 层数（正整数）或 `"all"`（真递归）；缺省 = 1 层（与读面 `depth` 同语义）。 */
	depth?: number | "all";
}

/**
 * 子母工单层级树：**委托**读面的 `get_sub_issues`（真递归 / 节点预算 / 成环计数都在那里）。
 *
 * 返回值是读面 JSON 文本本身（工具层原样回传）⇒ `getTree` 与
 * `issue.get(method:"get_sub_issues")` 的输出逐字节相等，不存在第二份树投影。
 */
export async function getTree(
	cli: OneDevClient,
	parentRef: string,
	opts: TreeOptions = {},
	signal?: AbortSignal
): Promise<string> {
	const scoped = withCallSignal(cli, signal);
	return issueRead(scoped, {
		ref: parentRef,
		project: opts.defaultProject,
		method: "get_sub_issues",
		depth: opts.depth,
		closedStates: stateConfig().closedStates,
	});
}

export interface CloseBatchOptions {
	/** 流转留痕评论（幂等 noop 路径不投递，见 `closeIssue`）。 */
	comment?: string;
	/** 工作流 promptFields 要求的字段（批量时同一份应用到每个 ref）。 */
	fields?: Record<string, unknown>;
	defaultProject?: string;
	/** Map Guard：允许关 wayfinder 主地图（不触发复活）。 */
	closeMap?: boolean;
	/**
	 * 406 提示的候选状态名。**工具层恒传**（`stateCandidatesFrom(cfg)`：别名表取值 +
	 * closedStates + reopenState）——漏传会漂成 stock 四态，把本实例的真名藏起来。
	 */
	stateCandidates?: readonly string[];
	/** Map Guard 复活地图的目标态；缺省取配置的 `reopenState`。 */
	reopenState?: string;
}

/** 批量关单并带 Map Guard 守护（唯一实现 = `closeIssue`，本函数只做接线）。 */
export function closeBatch(
	cli: OneDevClient,
	refs: string[],
	options: CloseBatchOptions = {},
	signal?: AbortSignal
): Promise<CloseBatchResult> {
	const cfg = stateConfig();
	const candidates =
		options.stateCandidates ?? stateCandidateNames([...cfg.closedStates, cfg.reopenState]);
	return closeIssue(withCallSignal(cli, signal), refs, {
		comment: options.comment,
		fields: options.fields,
		defaultProject: options.defaultProject,
		closedStates: cfg.closedStates,
		stateCandidates: candidates,
		closeMap: options.closeMap,
		reopenState: options.reopenState ?? cfg.reopenState,
	});
}
