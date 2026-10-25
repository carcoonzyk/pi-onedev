/**
 * 服务端**契约自省**面（pi-onedev#73）：让 agent 在运行时问实例「你能接受什么」，
 * 而不是靠硬编码猜测字段池与提交规范。
 *
 * ---------------------------------------------------------------------------
 * 一手端点事实（server-core `ai/TodResource` + `rest/resource/SettingResource`）
 * ---------------------------------------------------------------------------
 * | 端点 | 权限 |
 * | --- | --- |
 * | `GET /tod/get-valid-issue-fields` | 仅需登录（`SecurityUtils.getUser() == null` ⇒ 401） |
 * | `GET /tod/get-valid-issue-links` | 仅需登录 |
 * | `GET /tod/get-issue-query-description` | 仅需登录（返回 **HTML 转义**文本，实测 10.9KB） |
 * | `GET /tod/get-commit-message-requirement?project&branch` | 登录 + `canWriteCode(project)` |
 * | `GET /settings/issue` | **管理员**（否则 403） |
 *
 * 关键不对称：`/tod/get-valid-issue-fields` 只给 `{type, description}`，**枚举值藏在
 * description 文案里**（`Expects one of: A, B, C`）；真正的颜色化枚举在
 * `/settings/issue.fieldSpecs[].choiceProvider.choices[]`。所以本模块的策略是
 * **分层自省**：先用人人可读的 `/tod` 端点拿到字段面，再**尽力**用管理员端点补上
 * 结构化枚举；补不上就从文案里解析（`choicesSource:"description"`），再不行就
 * 如实给 null。补全那一步的失败按 diagnosis 记录（`forbidden` ≠ `not-found`），
 * **绝不把无权限说成失败**。
 */

import { type FetchOutcome, type ProbeResult, fetchEndpoint } from "./capability-probe.js";
import { type OneDevClient, OneDevError } from "./client.js";

/** 自省分区（工具面 `schemaAction` 的单一真相源）。 */
/** `/tod/get-issue-query-description` 的默认/最大回吐长度（原文 10.9KB，默认不能全倒）。 */
export const DEFAULT_QUERY_DESCRIPTION_CHARS = 4000;
export const MAX_QUERY_DESCRIPTION_CHARS = 20000;

export interface FieldChoice {
	value: string;
	color: string | null;
}

interface IssueFieldInfo {
	name: string;
	/** `scalar` = 单值字符串，`array` = 多值字符串数组。 */
	shape: "scalar" | "array";
	description: string;
	/** 枚举池：来自管理员端点（带色值）或文案解析（无色值）。 */
	choices: FieldChoice[] | null;
}

/** 枚举来源：管理员端点的结构化值 > description 文案解析 > 无。 */
type ChoicesSource = "issue-setting" | "description" | null;

export interface SchemaFieldsResult {
	ok: boolean;
	diagnosis: string;
	httpStatus: number | null;
	count: number;
	fields: IssueFieldInfo[];
	choicesSource: ChoicesSource;
	/** 枚举补全那一步的探测结论（含 `forbidden`/`not-found`，不是失败）。 */
	enrichment: ProbeResult | null;
	hint?: string;
}

export interface SchemaLinksResult {
	ok: boolean;
	diagnosis: string;
	httpStatus: number | null;
	count: number;
	links: string[];
	hint?: string;
}

export function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/** `escapeHtml5` 的五个基础实体还原（正文是 DSL 语法，`&quot;` 直接把语法读废）。 */
export function unescapeHtml(text: string): string {
	return text
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/** 从 `/tod` 的 description 文案里抽枚举（服务端把枚举塞在散文里）。 */
function parseChoicesFromDescription(description: string): string[] {
	const m =
		/Expects one or more of:\s*(.+)$/.exec(description) ??
		/Expects one of:\s*(.+)$/.exec(description);
	if (!m) return [];
	return m[1]
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/** `choiceProvider.choices[]` → `{value,color}[]`（非 Choice 字段回空数组）。 */
export function choicesOfSpec(spec: unknown): FieldChoice[] {
	if (spec === null || typeof spec !== "object") return [];
	const provider = (spec as { choiceProvider?: unknown }).choiceProvider;
	if (provider === null || typeof provider !== "object") return [];
	const raw = (provider as { choices?: unknown }).choices;
	if (!Array.isArray(raw)) return [];
	return raw
		.map((c) => {
			if (c === null || typeof c !== "object") return null;
			const value = (c as { value?: unknown }).value;
			if (typeof value !== "string") return null;
			const color = (c as { color?: unknown }).color;
			return { value, color: typeof color === "string" ? color : null };
		})
		.filter((c): c is FieldChoice => c !== null);
}

function settingsSpecIndex(fieldSpecs: unknown): Map<string, unknown> {
	const index = new Map<string, unknown>();
	if (!Array.isArray(fieldSpecs)) return index;
	for (const spec of fieldSpecs) {
		if (spec === null || typeof spec !== "object") continue;
		const name = (spec as { name?: unknown }).name;
		if (typeof name === "string") index.set(name, spec);
	}
	return index;
}

/** 字段自省：`/tod/get-valid-issue-fields` + 尽力用 `/settings/issue` 补枚举。 */
export async function schemaFields(cli: OneDevClient): Promise<SchemaFieldsResult> {
	const fieldsOutcome: FetchOutcome = await fetchEndpoint(cli, {
		label: "tod/get-valid-issue-fields",
		path: "/tod/get-valid-issue-fields",
		expect: "object",
	});
	if (fieldsOutcome.result.diagnosis !== "ok") {
		return {
			ok: false,
			diagnosis: fieldsOutcome.result.diagnosis,
			httpStatus: fieldsOutcome.result.httpStatus,
			count: 0,
			fields: [],
			choicesSource: null,
			enrichment: null,
			hint:
				fieldsOutcome.result.diagnosis === "not-found"
					? "该实例没有 /tod/get-valid-issue-fields（可能是旧版本 OneDev 或 AI 端点被关闭）"
					: "字段自省需要登录凭据；检查账号配置",
		};
	}
	const raw = (fieldsOutcome.value ?? {}) as Record<string, unknown>;
	const settings = await fetchEndpoint(cli, {
		label: "settings/issue",
		path: "/settings/issue",
		expect: "object",
	});
	const specIndex =
		settings.result.diagnosis === "ok"
			? settingsSpecIndex((settings.value as { fieldSpecs?: unknown })?.fieldSpecs)
			: new Map<string, unknown>();

	const fields: IssueFieldInfo[] = [];
	let fromSettings = 0;
	let fromDescription = 0;
	for (const [name, def] of Object.entries(raw)) {
		const entry = (def ?? {}) as Record<string, unknown>;
		const description = typeof entry.description === "string" ? entry.description : "";
		const structured = choicesOfSpec(specIndex.get(name));
		let choices: FieldChoice[] | null = null;
		if (structured.length > 0) {
			choices = structured;
			fromSettings += 1;
		} else {
			const parsed = parseChoicesFromDescription(description);
			if (parsed.length > 0) {
				choices = parsed.map((value) => ({ value, color: null }));
				fromDescription += 1;
			}
		}
		fields.push({
			name,
			shape: entry.type === "array" ? "array" : "scalar",
			description,
			choices,
		});
	}
	const choicesSource: ChoicesSource =
		fromSettings > 0 ? "issue-setting" : fromDescription > 0 ? "description" : null;
	return {
		ok: true,
		diagnosis: "ok",
		httpStatus: 200,
		count: fields.length,
		fields,
		choicesSource,
		enrichment: settings.result,
	};
}

/** 链接名自省：`/tod/get-valid-issue-links`（只给名字，**没有** id）。 */
export async function schemaLinks(cli: OneDevClient): Promise<SchemaLinksResult> {
	const outcome = await fetchEndpoint(cli, {
		label: "tod/get-valid-issue-links",
		path: "/tod/get-valid-issue-links",
		expect: "array",
	});
	if (outcome.result.diagnosis !== "ok")
		return {
			ok: false,
			diagnosis: outcome.result.diagnosis,
			httpStatus: outcome.result.httpStatus,
			count: 0,
			links: [],
			hint: "链接名自省需要登录凭据",
		};
	const links = ((outcome.value ?? []) as unknown[]).map((v) => String(v));
	return {
		ok: true,
		diagnosis: "ok",
		httpStatus: 200,
		count: links.length,
		links,
	};
}
