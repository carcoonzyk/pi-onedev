/**
 * 工单**变更审计流**（pi-onedev#64）：`GET /issues/{id}/changes` 的可读时间线。
 *
 * ---------------------------------------------------------------------------
 * 一手 wire 事实（2026-10-26 在本实例实测）
 * ---------------------------------------------------------------------------
 * 每条 change 的形状是 `{id, date, data: {"@type": "Issue<X>ChangeData", ...}, issueId, userId}`：
 *   - `issue`/`user` 两个 `@ManyToOne` 字段被 `HibernateAnnotationIntrospector` 改名成
 *     `issueId`/`userId`（标量 id），**没有** user 对象 ⇒ 时间线只能给 `userId`；
 *   - `data` 是**多态载荷**（`Id.NAME` 类型信息），真实字段随子类不同：
 *     `IssueStateChangeData` 有 `oldState/newState`，`IssueFieldChangeData` 有
 *     `oldFields/newFields`（`{name,type,values[]}`），`IssueDescriptionChangeData`
 *     有 `oldDescription/newDescription`（**整篇正文**，绝不能原样回吐）。
 *
 * 因此本模块的核心是**载荷归一**：按 `@type` 派生 `kind`，产出**有界**的一行摘要 +
 * 结构化 detail，并且对未知类型如实标记 `unknown: true`（服务器加新类型时看得见，
 * 而不是静默变成一行空话）。
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { translateError } from "./errors.js";
import { issueOpBrief, resolveIssue } from "./issues.js";

export type AuditOrder = "asc" | "desc";

/** 时间线条目（归一后的形状）。 */
export interface ChangeEntry {
	id: number;
	/** ISO-8601 时间戳（服务端原样）。 */
	at: string | null;
	userId: number | null;
	/** 由 `@type` 派生：`IssueStateChangeData` → `state_change`。 */
	kind: string;
	/** 一行摘要（有界长度，绝不整段正文）。 */
	summary: string;
	/** 未知类型标记（服务端新增 change 类型时为 true）。 */
	unknown: boolean;
	detail?: Record<string, unknown>;
}

export interface ChangeWindow {
	ref: string;
	number: number;
	id: number;
	order: AuditOrder;
	offset: number;
	limit: number;
	totalCount: number;
	returned: number;
	truncated: boolean;
	nextOffset: number | null;
	changes: ChangeEntry[];
	hint?: string;
}

/** 窗口上限（防止把整张长命工单的审计流倒进上下文）。 */
export const MAX_CHANGE_WINDOW = 500;
export const DEFAULT_CHANGE_WINDOW = 100;
/** 单条摘要的字符上限（正文类变更只报长度，不报内容）。 */
export const MAX_SUMMARY_CHARS = 160;

/** 服务端 change 的原始形状（只声明我们真正读的字段）。 */
interface WireChange {
	id?: number;
	date?: string;
	userId?: number;
	data?: Record<string, unknown>;
}

function snake(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
		.toLowerCase();
}

/** `@type` → kind（`IssueStateChangeData` → `state_change`）。纯函数，离线可测。 */
export function kindOf(typeName: string): string {
	const stripped = typeName.replace(/^Issue/, "").replace(/Data$/, "");
	const kind = snake(stripped);
	return kind.length > 0 ? kind : "unknown";
}

function bound(text: string): string {
	return text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…` : text;
}

function asString(v: unknown): string | null {
	return typeof v === "string" ? v : null;
}

function asNumber(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** `Input` map（`{name,type,values[]}`）→ `{字段名: 逗号拼接值}`。 */
function fieldValues(raw: unknown): Record<string, string> {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, string> = {};
	for (const [name, def] of Object.entries(raw as Record<string, unknown>)) {
		const values =
			def !== null && typeof def === "object" && Array.isArray((def as { values?: unknown }).values)
				? ((def as { values: unknown[] }).values ?? []).map((v) => String(v))
				: [];
		out[name] = values.join(", ");
	}
	return out;
}

/** 字段差异：只报**值变了**的字段（新增/清空都算），最多 3 条 + `+N`。 */
function fieldDelta(
	oldRaw: unknown,
	newRaw: unknown
): { changed: Record<string, { from: string; to: string }>; more: number } {
	const before = fieldValues(oldRaw);
	const after = fieldValues(newRaw);
	const changed: Record<string, { from: string; to: string }> = {};
	for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
		const from = before[name] ?? "";
		const to = after[name] ?? "";
		if (from !== to) changed[name] = { from, to };
	}
	const names = Object.keys(changed);
	return { changed, more: Math.max(0, names.length - 3) };
}

function description(text: string): string {
	return text.length === 0 ? "(empty)" : text;
}

/**
 * 载荷归一：kind + 有界摘要 + detail + unknown 标记。
 *
 * 规则表按 kind 分派（不用正则匹配类型名，避免 `...StateChange...` 这类子串误命中）。
 * 未列入规则表的类型**不猜测**：报类型名 + 字段名清单，并 `unknown: true`。
 */
export function summarizeChange(data: Record<string, unknown>): {
	kind: string;
	summary: string;
	unknown: boolean;
	detail?: Record<string, unknown>;
} {
	const type = asString(data["@type"]) ?? "UnknownChangeData";
	const kind = kindOf(type);
	const detail: Record<string, unknown> = {};

	switch (kind) {
		case "state_change": {
			const oldState = asString(data.oldState);
			const newState = asString(data.newState);
			const delta = fieldDelta(data.oldFields, data.newFields);
			const fieldNames = Object.keys(delta.changed);
			if (fieldNames.length > 0) detail.fields = delta.changed;
			return {
				kind,
				summary: bound(
					`state: ${description(oldState ?? "?")} → ${description(newState ?? "?")}${
						fieldNames.length > 0 ? ` ; fields: ${fieldNames.join(", ")}` : ""
					}`
				),
				unknown: false,
				detail,
			};
		}
		case "title_change": {
			const from = asString(data.oldTitle) ?? "";
			const to = asString(data.newTitle) ?? "";
			detail.from = from;
			detail.to = to;
			return { kind, summary: bound(`title: "${from}" → "${to}"`), unknown: false, detail };
		}
		case "description_change": {
			const from = asString(data.oldDescription) ?? "";
			const to = asString(data.newDescription) ?? "";
			detail.oldChars = from.length;
			detail.newChars = to.length;
			detail.deltaChars = to.length - from.length;
			return {
				kind,
				// 只报长度：整篇正文进摘要就是上下文炸弹（一条就可能上万字符）
				summary: bound(
					`description: ${from.length} → ${to.length} chars (Δ${to.length - from.length})`
				),
				unknown: false,
				detail,
			};
		}
		case "field_change":
		case "batch_update": {
			const delta = fieldDelta(data.oldFields, data.newFields);
			const names = Object.keys(delta.changed);
			if (names.length > 0) detail.fields = delta.changed;
			const shown = names
				.slice(0, 3)
				.map(
					(n) => `${n}: ${delta.changed[n].from || "(none)"} → ${delta.changed[n].to || "(none)"}`
				);
			const suffix = names.length > 3 ? ` (+${names.length - 3} more)` : "";
			const parts: string[] = [];
			if (kind === "batch_update") {
				const oldState = asString(data.oldState);
				const newState = asString(data.newState);
				if (oldState !== null || newState !== null)
					parts.push(`state: ${oldState ?? "?"} → ${newState ?? "?"}`);
				const oldConf = data.oldConfidential;
				const newConf = data.newConfidential;
				if (typeof oldConf === "boolean" || typeof newConf === "boolean")
					parts.push(`confidential: ${String(oldConf)} → ${String(newConf)}`);
				const oldIt = Array.isArray(data.oldIterations) ? data.oldIterations : null;
				const newIt = Array.isArray(data.newIterations) ? data.newIterations : null;
				if (oldIt !== null || newIt !== null)
					parts.push(`iterations: [${(oldIt ?? []).join(", ")}] → [${(newIt ?? []).join(", ")}]`);
				if (names.length > 0) parts.push(`fields: ${shown.join(" ; ")}${suffix}`);
			} else if (names.length > 0) {
				parts.push(`fields: ${shown.join(" ; ")}${suffix}`);
			}
			return {
				kind,
				summary: bound(
					`${kind === "batch_update" ? "batch update" : "fields"}: ${parts.join(", ") || "(no visible delta)"}`
				),
				unknown: false,
				detail,
			};
		}
		case "confidential_change":
		case "project_change": {
			const fromKey = kind === "confidential_change" ? "oldConfidential" : "oldProject";
			const toKey = kind === "confidential_change" ? "newConfidential" : "newProject";
			const from = String(data[fromKey] ?? "?");
			const to = String(data[toKey] ?? "?");
			detail.from = data[fromKey] ?? null;
			detail.to = data[toKey] ?? null;
			return {
				kind,
				summary: bound(`${kind.replace(/_change$/, "")}: ${from} → ${to}`),
				unknown: false,
				detail,
			};
		}
		case "iteration_add":
		case "iteration_remove": {
			const name = asString(data.iteration) ?? "?";
			detail.iteration = name;
			return {
				kind,
				summary: bound(`iteration ${kind === "iteration_add" ? "added" : "removed"}: ${name}`),
				unknown: false,
				detail,
			};
		}
		case "iteration_change": {
			const from = Array.isArray(data.oldIterations)
				? (data.oldIterations as unknown[]).map(String)
				: [];
			const to = Array.isArray(data.newIterations)
				? (data.newIterations as unknown[]).map(String)
				: [];
			detail.from = from;
			detail.to = to;
			return {
				kind,
				summary: bound(`iterations: [${from.join(", ")}] → [${to.join(", ")}]`),
				unknown: false,
				detail,
			};
		}
		case "link_add":
		case "link_remove":
		case "link_change": {
			const linkName = asString(data.linkName) ?? "?";
			const linked = asString(data.linkedIssueNumber) ?? "?";
			const opposite = data.opposite === true;
			detail.linkName = linkName;
			detail.linkedIssueNumber = linked;
			detail.opposite = opposite;
			const verb = kind === "link_add" ? "added" : kind === "link_remove" ? "removed" : "changed";
			return {
				kind,
				summary: bound(
					`link ${verb}: "${linkName}" ${linked}${opposite ? " (opposite side)" : ""}`
				),
				unknown: false,
				detail,
			};
		}
		case "own_estimated_time_change":
		case "own_spent_time_change":
		case "total_estimated_time_change":
		case "total_spent_time_change": {
			const from = asNumber(data.oldValue);
			const to = asNumber(data.newValue);
			detail.oldMinutes = from;
			detail.newMinutes = to;
			const label = kind.replace(/_change$/, "");
			return {
				kind,
				summary: bound(`${label}: ${from ?? "?"} → ${to ?? "?"} minutes`),
				unknown: false,
				detail,
			};
		}
		case "referenced_from_issue":
		case "referenced_from_code_comment":
		case "referenced_from_pull_request": {
			const id =
				asNumber(data.issueId) ?? asNumber(data.commentId) ?? asNumber(data.requestId) ?? null;
			detail.sourceId = id;
			return {
				kind,
				summary: bound(`${kind}: id ${id ?? "?"}`),
				unknown: false,
				detail,
			};
		}
		case "comment_remove":
			return { kind, summary: "comment removed", unknown: false };
		default: {
			// 未知类型：不猜测语义，但把**字段名**如实列出（服务器加新类型时可见）
			const keys = Object.keys(data).filter((k) => k !== "@type");
			return {
				kind,
				summary: bound(`${type}: fields(${keys.join(", ")})`),
				unknown: true,
				detail: { type, fields: keys },
			};
		}
	}
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

function resolveOrder(order: AuditOrder | undefined): AuditOrder {
	if (order === undefined) return "asc";
	if (order === "asc" || order === "desc") return order;
	throw validation(
		`auditOrder 只接受 "asc" | "desc"（实际 ${JSON.stringify(order)}）`,
		'"asc"=最早在前（默认）；"desc"=最新在前（直接读尾部裁决）'
	);
}

function resolveLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_CHANGE_WINDOW;
	if (!Number.isInteger(limit) || limit < 1)
		throw validation(`limit 必须是 >=1 的整数（实际 ${JSON.stringify(limit)}）`, "不传则默认 100");
	if (limit > MAX_CHANGE_WINDOW)
		throw validation(
			`limit ${limit} 超过窗口上限 ${MAX_CHANGE_WINDOW}（拒绝静默钳制）`,
			`用 offset 分段读（每次 <= ${MAX_CHANGE_WINDOW}），或 auditOrder:"desc" 直接读最新`
		);
	return limit;
}

function resolveOffset(offset: number | undefined): number {
	if (offset === undefined) return 0;
	if (!Number.isInteger(offset) || offset < 0)
		throw validation(
			`offset 必须是 >=0 的整数（实际 ${JSON.stringify(offset)}）`,
			"offset 是 0-based 窗口起点"
		);
	return offset;
}

function toEntry(raw: WireChange): ChangeEntry {
	const data = raw.data ?? {};
	const normalized = summarizeChange(data);
	return {
		id: typeof raw.id === "number" ? raw.id : 0,
		at: asString(raw.date) ?? null,
		userId: asNumber(raw.userId),
		kind: normalized.kind,
		summary: normalized.summary,
		unknown: normalized.unknown,
		...(normalized.detail ? { detail: normalized.detail } : {}),
	};
}

export interface ListChangesParams {
	ref: string;
	defaultProject?: string;
	order?: AuditOrder;
	limit?: number;
	offset?: number;
}

/** 读审计时间线（窗口化在客户端做；服务端无 offset/count）。 */
export async function listIssueChanges(
	cli: OneDevClient,
	params: ListChangesParams
): Promise<ChangeWindow> {
	// 入参校验在任何 HTTP 之前（不允许"先发请求再报参数错"）
	const order = resolveOrder(params.order);
	const limit = resolveLimit(params.limit);
	const offset = resolveOffset(params.offset);
	try {
		const wire = await resolveIssue(cli, params.ref, params.defaultProject);
		const op = await issueOpBrief(cli, wire, { projectPath: params.defaultProject });
		const raw = await cli.get<WireChange[]>(`/issues/${wire.id}/changes`);
		const all = Array.isArray(raw) ? raw : [];
		const entries = all
			.map(toEntry)
			.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "") || a.id - b.id);
		const ordered = order === "desc" ? [...entries].reverse() : entries;
		const totalCount = ordered.length;
		const start = Math.min(offset, totalCount);
		const window = ordered.slice(start, start + limit);
		const returned = window.length;
		// 单一真相：truncated ⇔ 窗口未覆盖全部条目（不许静默少给）
		const truncated = returned < totalCount;
		const nextOffset = start + returned < totalCount ? start + returned : null;
		return {
			ref: op.ref,
			number: op.number,
			id: op.id ?? wire.id,
			order,
			offset,
			limit,
			totalCount,
			returned,
			truncated,
			nextOffset,
			changes: window,
			...(truncated
				? {
						hint: `本次窗口 ${returned}/${totalCount} 条；续读用 offset=${start + returned}，或 auditOrder:"desc" 直接读最新`,
					}
				: {}),
		};
	} catch (err) {
		if (err instanceof OneDevError && err.code === "VALIDATION") throw err;
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}
