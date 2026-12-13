/**
 * `onedev_issue(action:"create")` 的建档流程（pi-onedev#81 从 `src/tools/issue.ts` 抽出）。
 *
 * 抽出的理由不是"文件太长"，而是**建档有一条必须按序执行的前置校验链**，
 * 把它和 Tier-1 的 action 分发混在一个 switch 分支里，没人能一眼确认"这些校验
 * 是否真的在建单之前跑"（#66 / #81 的事故形态都是"票已经建出来了，才发现参数不对"）：
 *
 *   1. 密级形状（#66）—— 非布尔 ⇒ 一张票都不建（连项目解析都不发）；
 *   2. 模板回填/互斥/变量拼错（#81）—— 都在 `createIssue` **之前**抛（零工单）；
 *   3. 才轮到 resolveProject → createIssue → parentRef 关联；
 *   4. 批量子票（`subIssues`）**不在本模块**：它由内部批量模块的 `decompose` 承担
 *      （pi-onedev#218 / 决策 #13558 §6 —— 本模块曾经自带一份同名循环，与那套实现重复）。
 *
 * 顺序即契约：本模块把这条链写成**线性代码**，任何人插入新校验时都必须显式决定它在
 * 链上的位置，而不是散落在 switch 分支里靠读全文推断。
 */

import type { OneDevClient } from "../client.js";
// pi-onedev#218：批量子票由内部批量模块承担（本模块曾经自带一份同名循环 = 第二套实现）。
import { decompose } from "../codemode.js";
import { assertConfidentialFlag } from "../issues/confidential.js";
import { createIssue } from "../issues/create.js";
import type { FieldValues } from "../issues/field-errors.js";
import { resolveCreateDescription } from "../issues/templates.js";
import { addLink } from "../links.js";
import * as projectsOps from "../projects.js";

export interface CreateIssueFlowInput {
	/** 已由调用方校验过的项目引用（path / id）。 */
	project: string;
	title: string;
	description?: string;
	confidential?: boolean;
	/**
	 * #61: 工单字段（键 = display name，多值用数组）；形状校验在建单之前完成。
	 * create 侧的用户可读口径由 `issues/known-fields.ts` 的 `fieldsCreateDescription` 渲染
	 * （pi-onedev#151：清单只有一份，这里不写第二份字段名）。
	 */
	fields?: FieldValues;
	parentRef?: string;
	/** create: 批量为当前工单派生挂载的子工单（实现 = 内部批量模块的 `decompose`）。 */
	subIssues?: { title: string; description?: string }[];
	/** #81: 模板 kind（不传 description 时由它自动回填正文）。 */
	templateKind?: string;
	templateVars?: Record<string, string>;
}

/**
 * 建档流程本体；`text` 就是工具层的 JSON 文本（含 brief、parentLinked、`templateKind` 回显）。
 *
 * 置密失败**不**在本模块兜底：`createIssue` 已把 `confidentialWarning` 放进 brief
 * （工单已创建是既成事实，绝不静默吞掉失败）。
 */
export async function createIssueFlow(
	cli: OneDevClient,
	input: CreateIssueFlowInput
): Promise<string> {
	// —— 前置校验链（全部在建单之前；任何一条失败都不产生工单）——
	if (input.confidential !== undefined) assertConfidentialFlag(input.confidential);
	const auto = resolveCreateDescription({
		description: input.description,
		templateKind: input.templateKind,
		templateVars: input.templateVars,
	});

	// —— 写路径 ——
	const proj = await projectsOps.resolveProject(cli, input.project);
	const created = await createIssue(cli, {
		projectId: proj.id,
		title: input.title,
		description: auto.description,
		confidential: input.confidential,
		// #61: 字段写在建单本身（非法值 ⇒ 服务端不建票，错误信封点名字段）。
		fields: input.fields,
	});
	const currentRef = `${proj.path}#${created.number}`;

	let parentLinked = false;
	if (input.parentRef) {
		try {
			await addLink(cli, {
				source: input.parentRef,
				target: currentRef,
				specId: 1,
				defaultProject: proj.path,
			});
			parentLinked = true;
		} catch (e) {
			console.warn(`[onedev_issue] Failed to link parent ${input.parentRef}:`, e);
		}
	}

	// —— 批量子票（pi-onedev#218：实现只有一处 = 内部批量模块）——
	// 父票上下文直接传下去：它是**刚刚**由本流程建出的，再解析一遍纯属浪费三次 GET。
	const batch =
		input.subIssues === undefined || input.subIssues.length === 0
			? undefined
			: await decompose(cli, currentRef, input.subIssues, {
					defaultProject: proj.path,
					parent: { ref: currentRef, projectId: proj.id, projectPath: proj.path },
				});

	return JSON.stringify(
		{
			...created,
			project: proj.path,
			parentRef: input.parentRef ?? null,
			parentLinked,
			// #81: 回显实际套用的模板 kind（未用模板则不出现）。
			...(auto.templateKind !== undefined ? { templateKind: auto.templateKind } : {}),
			// 成功条目与改前同形（键名/顺序不变）；失败条目改前只有 console.warn，现在进信封。
			...(batch !== undefined && batch.subIssues.length > 0 ? { subIssues: batch.subIssues } : {}),
			...(batch !== undefined && batch.failures.length > 0 ? { failures: batch.failures } : {}),
		},
		null,
		2
	);
}
