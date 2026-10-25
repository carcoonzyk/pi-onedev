/**
 * 工单模板（Issue Templates）—— **纯插件侧**的结构化正文骨架 + 变量填充（pi-onedev#81）。
 *
 * ---------------------------------------------------------------------------
 * 为什么是插件侧内置，而不是向服务端要
 * ---------------------------------------------------------------------------
 * 服务端的 `IssueTemplate` 模型确实存在（`GlobalIssueSetting.issueTemplates`，
 * `IssueTemplate.matches(Issue)` 按 `issueQuery` 自动匹配），但本实例的 `~api` 面上
 * **没有任何 REST 端点把模板读出来**：`GET /issues/templates*` 不存在，
 * `GET /settings/*` 也没有 issue 模板面。为一件事去猜端点等于制造"以为拿到了"的假象
 * （#42 记载的事故形态），故本模块只声明**已知的、可判定的**模板，零 HTTP。
 *
 * 模板内容的唯一来源是 wayfinder 技能契约（`## Destination` / `## Notes` /
 * `## Decisions so far` / `## Not yet specified` / `## Out of scope` 五段式地图，
 * 以及 `research` / `task` 两类票面骨架）——不臆造第三套规范。
 *
 * ---------------------------------------------------------------------------
 * 变量填充纪律（每一处静默都是 bug）
 * ---------------------------------------------------------------------------
 *   - 未知模板 kind ⇒ VALIDATION，**列出合法 kind**（不猜、不退回默认模板）；
 *   - 未知变量名 ⇒ VALIDATION，**列出该模板声明的变量**（拼错的变量名若被静默忽略，
 *     渲染结果里就只剩一个 TODO 占位，调用方会以为填过了）；
 *   - 必填变量缺失 ⇒ VALIDATION（地图没有 Destination 就不是地图）；
 *   - 可选变量缺失 ⇒ 渲染成 `<!-- TODO(name) -->`（**可见**占位，不是空白）。
 */

import { OneDevError } from "../client.js";

/** 内置模板 kind（`onedev_issue` 的 `templateKind` 枚举来源）。 */
export const TEMPLATE_KINDS = ["map", "research", "task"] as const;

export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export interface TemplateSpec {
	kind: TemplateKind;
	/** 一行说明（错误提示与输出都用它，避免出现两套措辞）。 */
	summary: string;
	/** 骨架里声明的变量名（顺序即报错清单顺序）。 */
	vars: readonly string[];
	requiredVars: readonly string[];
	body: string;
}

/**
 * 五段式 wayfinder 地图（`docs` 里称为「地图正文」；wayfinder SKILL 的 "The map body"）。
 * `Decisions so far` 是索引而非仓库：一行一条、指向票面，故不给变量位。
 */
const MAP_BODY = `## Destination

{{destination}}

## Notes

{{notes}}

## Decisions so far

<!-- 一行一条已关闭决策票：[<票名>](链接): <一句话结论>。本段只做索引，细节留在票里 -->

## Not yet specified

{{notYetSpecified}}

## Out of scope

{{outOfScope}}
`;

/** `research` 票：问题 + 结论（AFK，解决的问题"决策在等的事实"）。 */
const RESEARCH_BODY = `## Question

{{question}}

## Findings

{{findings}}
`;

/** `task` 票：要做什么 + 判据（HITL/AFK，做完了决策才能开始）。 */
const TASK_BODY = `## Question

{{question}}

## Work

{{work}}

## Done when

{{doneWhen}}
`;

const SPECS: Record<TemplateKind, TemplateSpec> = {
	map: {
		kind: "map",
		summary:
			"wayfinder 五段式地图（Destination / Notes / Decisions so far / Not yet specified / Out of scope）",
		vars: ["destination", "notes", "notYetSpecified", "outOfScope"],
		requiredVars: ["destination"],
		body: MAP_BODY,
	},
	research: {
		kind: "research",
		summary: "research 票（Question / Findings）",
		vars: ["question", "findings"],
		requiredVars: ["question"],
		body: RESEARCH_BODY,
	},
	task: {
		kind: "task",
		summary: "task 票（Question / Work / Done when）",
		vars: ["question", "work", "doneWhen"],
		requiredVars: ["question"],
		body: TASK_BODY,
	},
};

export interface RenderedTemplate {
	kind: TemplateKind;
	/** 渲染后的 markdown（可直接作为 `description` 写入）。 */
	body: string;
	/** 实际填进去的变量名。 */
	provided: string[];
	/** 未提供 ⇒ 留下 `<!-- TODO(name) -->` 占位（可选变量）。 */
	missing: string[];
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

function templateOf(kind: string): TemplateSpec {
	if (!Object.hasOwn(SPECS, kind))
		throw validation(
			`未知的模板 kind: ${JSON.stringify(kind)}；合法值只有 ${TEMPLATE_KINDS.join(" | ")}`,
			`任选其一：${TEMPLATE_KINDS.map((k) => `${k}（${SPECS[k].summary}）`).join("；")}`
		);
	return SPECS[kind as TemplateKind];
}

/** 该 kind 的模板说明书（供 `action:"template"` 不带 kind 时自省；不猜默认模板）。 */
export function describeIssueTemplates(): TemplateSpec[] {
	return TEMPLATE_KINDS.map((k) => ({ ...SPECS[k] }));
}

/**
 * 渲染一个模板骨架。
 *
 * @param kind  模板 kind（`map` / `research` / `task`）；未知 ⇒ VALIDATION。
 * @param vars  变量表；未知键 / 必填缺失 ⇒ VALIDATION（**不做**"部分成功"）。
 */
export function renderIssueTemplate(
	kind: string,
	vars: Record<string, string> = {}
): RenderedTemplate {
	const spec = templateOf(kind);
	const keys = Object.keys(vars);
	const unknown = keys.filter((k) => !spec.vars.includes(k));
	if (unknown.length > 0)
		throw validation(
			`模板 ${spec.kind} 不认识变量 ${unknown.map((k) => JSON.stringify(k)).join("、")}；该模板声明的变量：${spec.vars.join(" | ")}`,
			"变量名拼错时若被静默忽略，渲染结果只会剩一个 TODO 占位，等于没填"
		);
	const missingRequired = spec.requiredVars.filter((k) => {
		const v = vars[k];
		return v === undefined || v.trim().length === 0;
	});
	if (missingRequired.length > 0)
		throw validation(
			`模板 ${spec.kind} 缺少必填变量 ${missingRequired.join("、")}（未渲染，零写入）`,
			`必填：${spec.requiredVars.join(" | ")}；可选：${spec.vars
				.filter((k) => !spec.requiredVars.includes(k))
				.join(" | ")}`
		);

	let body = spec.body;
	for (const name of spec.vars) {
		const value = vars[name];
		const replacement =
			value === undefined || value.trim().length === 0 ? `<!-- TODO(${name}) -->` : value;
		body = body.split(`{{${name}}}`).join(replacement);
	}
	if (body.includes("{{"))
		throw validation(
			`模板 ${spec.kind} 渲染后仍残留 {{…}} 占位：模板骨架与变量声明不一致（bug，不是调用方错误）`,
			"这是模板自身的缺陷：骨架里的占位必须都在 vars 里声明"
		);
	return {
		kind: spec.kind,
		body,
		provided: spec.vars.filter((k) => {
			const v = vars[k];
			return v !== undefined && v.trim().length > 0;
		}),
		missing: spec.vars.filter((k) => {
			const v = vars[k];
			return v === undefined || v.trim().length === 0;
		}),
	};
}

/**
 * `create` 的**缺省正文回填**（#81 验收轴 2）：给了 `templateKind` 但没给 `description`
 * ⇒ 用模板骨架渲染出正文。
 *
 * 三个静默陷阱全部点名报错：
 *   - `description` 与 `templateKind` 同传 ⇒ 互斥（与 #42 的 description ⇄ descriptionEdits
 *     同一套语义：两个正文来源同时存在时“谁赢”是歧义，不允许静默择一）；
 *   - `templateVars` 没有 `templateKind` ⇒ 无处可填（静默忽略等于“以为填过了”）；
 *   - `templateKind` 未知 ⇒ 列出合法 kind（见 {@link renderIssueTemplate}）。
 */
export function resolveCreateDescription(input: {
	description?: string;
	templateKind?: string;
	templateVars?: Record<string, string>;
}): { description?: string; templateKind?: TemplateKind } {
	if (input.templateKind === undefined) {
		if (input.templateVars !== undefined)
			throw validation(
				"templateVars 需要同时提供 templateKind：没有模板就无处可填（静默忽略等于「以为填过了」）",
				`任选其一：${TEMPLATE_KINDS.join(" | ")}`
			);
		return { description: input.description };
	}
	if (input.description !== undefined)
		throw validation(
			"description 与 templateKind 互斥：正文已有整篇内容，再套模板骨架会与其重叠（未创建任何工单）",
			"要模板骨架就不传 description；要自己的正文就不传 templateKind"
		);
	const rendered = renderIssueTemplate(input.templateKind, input.templateVars);
	return { description: rendered.body, templateKind: rendered.kind };
}
