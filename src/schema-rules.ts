/**
 * 服务端**契约自省**的另一半（pi-onedev#73）：查询 DSL / 提交规范 / 管理员视图 / 能力矩阵。
 *
 * 与 ./schema.ts 的分工：那边是「字段与链接名」两条**人人可读**的自省 + 共享类型与
 * helper；这边是**需要额外权限或需要矩阵化**的四条。schema.ts 会对着
 * `/settings/issue` 做一次「尽力补枚举」，那一步的 diagnosis 在这里被复用进 `all`
 * 的矩阵，所以两边共用同一份 {ProbeResult} 语义（见 ./capability.ts）。
 */

import type { ProbeResult } from "./capability-probe.js";
import { fetchEndpoint } from "./capability-probe.js";
import { type OneDevClient, OneDevError } from "./client.js";
import {
	DEFAULT_QUERY_DESCRIPTION_CHARS,
	type FieldChoice,
	MAX_QUERY_DESCRIPTION_CHARS,
	choicesOfSpec,
	schemaFields,
	schemaLinks,
	unescapeHtml,
	validation,
} from "./schema.js";

/** 自省分区（`schemaAction` 的取值面）。 */
type SchemaSection = "fields" | "links" | "query" | "commit-rules" | "issue-settings" | "all";

export interface SchemaQueryResult {
	ok: boolean;
	diagnosis: string;
	httpStatus: number | null;
	totalChars: number;
	returnedChars: number;
	truncated: boolean;
	maxChars: number;
	text: string;
}

export interface SchemaCommitRulesResult {
	ok: boolean;
	diagnosis: string;
	httpStatus: number | null;
	project: string;
	branch: string;
	/** true = 该分支确实配了一个非空要求；false = 未配置（服务端回 null）。 */
	applies: boolean;
	requirement: string | null;
}

export interface IssueSettingsResult {
	ok: boolean;
	diagnosis: string;
	httpStatus: number | null;
	stateSpecs: string[];
	fieldSpecs: { name: string; type: string; allowMultiple: boolean; choices: FieldChoice[] }[];
	timeTrackingSetting: Record<string, unknown> | null;
	hint?: string;
}

export interface SchemaAllResult {
	ok: boolean;
	/** 每个分区的探测结论矩阵（403/404/406 各自可辨）。 */
	matrix: ProbeResult[];
	sections: Partial<Record<SchemaSection, unknown>>;
}

function resolveMaxChars(maxChars: number | undefined): number {
	if (maxChars === undefined) return DEFAULT_QUERY_DESCRIPTION_CHARS;
	if (!Number.isInteger(maxChars) || maxChars < 1)
		throw validation(
			`maxChars 必须是 >=1 的整数（实际 ${JSON.stringify(maxChars)}）`,
			`默认 ${DEFAULT_QUERY_DESCRIPTION_CHARS}，上限 ${MAX_QUERY_DESCRIPTION_CHARS}`
		);
	if (maxChars > MAX_QUERY_DESCRIPTION_CHARS)
		throw validation(
			`maxChars ${maxChars} 超过上限 ${MAX_QUERY_DESCRIPTION_CHARS}（拒绝静默钳制）`,
			"要读全文请显式给更大的 maxChars（不超过上限），或分段读"
		);
	return maxChars;
}

/** 查询 DSL 自省：`/tod/get-issue-query-description`（HTML 转义文本，按 maxChars 截断）。 */
export async function schemaQuery(
	cli: OneDevClient,
	opts: { maxChars?: number } = {}
): Promise<SchemaQueryResult> {
	const maxChars = resolveMaxChars(opts.maxChars);
	const outcome = await fetchEndpoint(cli, {
		label: "tod/get-issue-query-description",
		path: "/tod/get-issue-query-description",
		expect: "text",
	});
	if (outcome.result.diagnosis !== "ok")
		return {
			ok: false,
			diagnosis: outcome.result.diagnosis,
			httpStatus: outcome.result.httpStatus,
			totalChars: 0,
			returnedChars: 0,
			truncated: false,
			maxChars,
			text: "",
		};
	const full = unescapeHtml(String(outcome.value ?? ""));
	const text = full.slice(0, maxChars);
	return {
		ok: true,
		diagnosis: "ok",
		httpStatus: 200,
		totalChars: full.length,
		returnedChars: text.length,
		truncated: text.length < full.length,
		maxChars,
		text,
	};
}

/** 提交信息规范自省：`/tod/get-commit-message-requirement`（未配置回 null）。 */
export async function schemaCommitRules(
	cli: OneDevClient,
	opts: { project: string; branch: string }
): Promise<SchemaCommitRulesResult> {
	const project = opts.project?.trim();
	const branch = opts.branch?.trim();
	if (!project)
		throw validation("commit-rules 需要 project", '例如 project:"pi-onedev"（扁平完整路径）');
	if (!branch)
		throw validation(
			"commit-rules 需要 branch",
			'OneDev 的项目 wire 不暴露 defaultBranch，BranchProtection 按分支名查；请显式给 branch（如 "main"）'
		);
	const outcome = await fetchEndpoint(cli, {
		label: "tod/get-commit-message-requirement",
		path: "/tod/get-commit-message-requirement",
		query: { project, branch },
		// 未配置时服务端回 null ⇒ Jersey 写空体 ⇒ 客户端读到 undefined（**不是 drift**）
		expect: "any",
	});
	if (outcome.result.diagnosis !== "ok")
		return {
			ok: false,
			diagnosis: outcome.result.diagnosis,
			httpStatus: outcome.result.httpStatus,
			project,
			branch,
			applies: false,
			requirement: null,
		};
	const requirement = typeof outcome.value === "string" ? outcome.value.trim() : "";
	return {
		ok: true,
		diagnosis: "ok",
		httpStatus: 200,
		project,
		branch,
		applies: requirement.length > 0,
		requirement: requirement.length > 0 ? requirement : null,
	};
}

/** 管理员级全量 issue 设置（403 时返回 forbidden 结论而非异常）。 */
export async function schemaIssueSettings(cli: OneDevClient): Promise<IssueSettingsResult> {
	const outcome = await fetchEndpoint(cli, {
		label: "settings/issue",
		path: "/settings/issue",
		expect: "object",
	});
	if (outcome.result.diagnosis !== "ok")
		return {
			ok: false,
			diagnosis: outcome.result.diagnosis,
			httpStatus: outcome.result.httpStatus,
			stateSpecs: [],
			fieldSpecs: [],
			timeTrackingSetting: null,
			hint:
				outcome.result.diagnosis === "forbidden"
					? '该端点需要**管理员**权限（SettingResource.getIssueSetting 里 isAdministrator 才放行）。换个管理员账号可读；字段枚举可先用 schemaAction:"fields" 从 /tod 面拿。'
					: outcome.result.diagnosis === "not-found"
						? "该实例没有 /settings/issue（版本不含此资源），不是权限问题。"
						: undefined,
		};
	const raw = (outcome.value ?? {}) as Record<string, unknown>;
	const stateSpecs = Array.isArray(raw.stateSpecs)
		? raw.stateSpecs
				.map((s) =>
					s !== null && typeof s === "object" && typeof (s as { name?: unknown }).name === "string"
						? (s as { name: string }).name
						: null
				)
				.filter((n): n is string => n !== null)
		: [];
	const fieldSpecs = Array.isArray(raw.fieldSpecs)
		? raw.fieldSpecs.flatMap((spec) => {
				if (spec === null || typeof spec !== "object") return [];
				const s = spec as Record<string, unknown>;
				if (typeof s.name !== "string") return [];
				return [
					{
						name: s.name,
						type: typeof s["@type"] === "string" ? s["@type"] : "FieldSpec",
						allowMultiple: s.allowMultiple === true,
						choices: choicesOfSpec(s),
					},
				];
			})
		: [];
	return {
		ok: true,
		diagnosis: "ok",
		httpStatus: 200,
		stateSpecs,
		fieldSpecs,
		timeTrackingSetting:
			raw.timeTrackingSetting !== null && typeof raw.timeTrackingSetting === "object"
				? (raw.timeTrackingSetting as Record<string, unknown>)
				: null,
	};
}

export interface SchemaAllResult {
	ok: boolean;
	/** 每个分区的探测结论矩阵（403/404/406 各自可辨）。 */
	matrix: ProbeResult[];
	sections: Partial<Record<SchemaSection, unknown>>;
}

/** 全量自省：可读的都读，不可读/不存在的如实落进 matrix。 */
export async function schemaAll(
	cli: OneDevClient,
	opts: { project?: string; branch?: string; maxChars?: number }
): Promise<SchemaAllResult> {
	const fields = await schemaFields(cli);
	const links = await schemaLinks(cli);
	const query = await schemaQuery(cli, { maxChars: opts.maxChars });
	const settings = await schemaIssueSettings(cli);

	const matrix: ProbeResult[] = [
		{
			label: "tod/get-valid-issue-fields",
			endpoint: "/tod/get-valid-issue-fields",
			diagnosis: fields.diagnosis as ProbeResult["diagnosis"],
			httpStatus: fields.httpStatus,
			message: null,
		},
		{
			label: "tod/get-valid-issue-links",
			endpoint: "/tod/get-valid-issue-links",
			diagnosis: links.diagnosis as ProbeResult["diagnosis"],
			httpStatus: links.httpStatus,
			message: null,
		},
		{
			label: "tod/get-issue-query-description",
			endpoint: "/tod/get-issue-query-description",
			diagnosis: query.diagnosis as ProbeResult["diagnosis"],
			httpStatus: query.httpStatus,
			message: null,
		},
		fields.enrichment ?? {
			label: "settings/issue",
			endpoint: "/settings/issue",
			diagnosis: settings.diagnosis as ProbeResult["diagnosis"],
			httpStatus: settings.httpStatus,
			message: null,
		},
	];

	const sections: Partial<Record<SchemaSection, unknown>> = {
		fields,
		links,
		query,
		"issue-settings": settings,
	};

	if (opts.project && opts.branch) {
		const rules = await schemaCommitRules(cli, { project: opts.project, branch: opts.branch });
		sections["commit-rules"] = rules;
		matrix.push({
			label: "tod/get-commit-message-requirement",
			endpoint: "/tod/get-commit-message-requirement",
			diagnosis: rules.diagnosis as ProbeResult["diagnosis"],
			httpStatus: rules.httpStatus,
			message: null,
		});
	}

	return {
		ok: matrix.every((m) => m.diagnosis === "ok"),
		matrix,
		sections,
	};
}
