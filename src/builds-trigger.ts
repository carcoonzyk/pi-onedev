/**
 * 构建触发（pi-onedev#264 = #253 决议）：`POST /job-runs` 两形态。
 *
 * 端点事实（OneDev 16.9.2 源码 JobRunResource + JobRunOnCommit / JobRunOnPullRequest）：
 * - 抽象 `JobRun` 走 Jackson 默认类型属性（`@type` 必填）；
 * - OnCommit 需 `projectId` + `commitHash` + `refName`（须 `refs/` 前缀）+ `jobName`；
 * - OnPullRequest 只需 `pullRequestId`（merge preview 由服务端算）；
 * - `params` 是 `Map<String,List<String>>`（值必须是数组）；`reason` `@NotEmpty`；
 * - 返回 build id（Long）→ 插件出口 `{buildId}`。
 *
 * 两形态判定：`trigger` 带 `pullRequestId` ⇒ JobRunOnPullRequest；否则 JobRunOnCommit。
 * 所有入参失败面（未知字段 / 缺必填 / 非法 params / 混形）在 `parseTrigger` 里零 HTTP
 * 抛出 `VALIDATION`；`triggerBuild` 只负责需要 HTTP 的 id 解析与反查。
 */

import type { OneDevClient } from "./client.js";
import { normalizeProjectPath } from "./format.js";
import { OneDevError } from "./runtime/error.js";

/** 触发形态（#253）：`trigger` 嵌套对象归一后的两种 wire 路线。 */
export interface TriggerOnCommit {
	readonly kind: "onCommit";
	readonly project: string;
	readonly ref: string;
	readonly commit?: string;
	readonly job: string;
	readonly reason: string;
	readonly params: Record<string, string[]>;
}

export interface TriggerOnPullRequest {
	readonly kind: "onPullRequest";
	readonly pullRequestId: number;
	readonly job: string;
	readonly reason: string;
	readonly params: Record<string, string[]>;
}

export type ParsedTrigger = TriggerOnCommit | TriggerOnPullRequest;

export interface TriggerBuildResult {
	buildId: number;
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

const TRIGGER_KEYS = [
	"project",
	"ref",
	"job",
	"pullRequestId",
	"commit",
	"reason",
	"params",
] as const;

const DEFAULT_TRIGGER_REASON = "agent trigger";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string, context: string): string {
	if (typeof value !== "string" || value.trim().length === 0)
		throw validation(
			`trigger.${field} 必须是非空字符串（实际 ${JSON.stringify(value)}）`,
			`${context} 请传 trigger.${field}`
		);
	return value;
}

function normalizeReason(value: unknown): string {
	if (value === undefined) return DEFAULT_TRIGGER_REASON;
	if (typeof value !== "string" || value.trim().length === 0)
		throw validation(
			`trigger.reason 必须是非空字符串（实际 ${JSON.stringify(value)}）`,
			`可省略（默认 "${DEFAULT_TRIGGER_REASON}"），或传非空字符串`
		);
	return value;
}

function normalizeParams(raw: unknown): Record<string, string[]> {
	if (raw === undefined) return {};
	if (!isRecord(raw))
		throw validation(
			`trigger.params 只接受 Record<string,string[]>（实际 ${JSON.stringify(raw)}）`,
			'形如 {"env":["prod"]}；值必须是字符串数组，不接受裸字符串（服务端 400）'
		);
	const out: Record<string, string[]> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
			throw validation(
				`trigger.params["${key}"] 必须是字符串数组（实际 ${JSON.stringify(value)}）`,
				'形如 {"env":["prod"]}；值必须是字符串数组，不接受裸字符串（服务端 400）'
			);
		out[key] = [...(value as string[])];
	}
	return out;
}

/** `main` → `refs/heads/main`；已带 `refs/` 前缀原样保留（#253 决议）。 */
function normalizeRef(raw: string): string {
	const trimmed = raw.trim();
	return trimmed.startsWith("refs/") ? trimmed : `refs/heads/${trimmed}`;
}

/**
 * 纯校验 + 归一（零 HTTP）：`trigger` 嵌套对象 → 两种形态之一。
 *
 * 所有失败面（未知字段 / 缺必填 / 非法类型 / 非法 params / 非 heads|tags ref 缺 commit）
 * 都在任何上游请求之前抛 `VALIDATION`。
 */
export function parseTrigger(input: unknown): ParsedTrigger {
	if (!isRecord(input))
		throw validation(
			"trigger 必须是对象（{project, ref, job, …} 或 {pullRequestId, job}）",
			"OnCommit: {project, ref, job, commit?, reason?, params?}；OnPullRequest: {pullRequestId, job, reason?, params?}"
		);

	const unknown = Object.keys(input).filter(
		(key) => !(TRIGGER_KEYS as readonly string[]).includes(key)
	);
	if (unknown.length > 0)
		throw validation(
			`trigger 含未知字段 ${unknown.map((k) => `"${k}"`).join("、")}`,
			`合法字段：${TRIGGER_KEYS.join(" / ")}`
		);

	const job = requireNonEmptyString(input.job, "job", "触发构建");
	const reason = normalizeReason(input.reason);
	const params = normalizeParams(input.params);

	if (input.pullRequestId !== undefined) {
		const pr = input.pullRequestId;
		if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0)
			throw validation(
				`trigger.pullRequestId 必须是正整数（实际 ${JSON.stringify(pr)}）`,
				"PR 触发：{pullRequestId, job, reason?, params?}"
			);
		return { kind: "onPullRequest", pullRequestId: pr, job, reason, params };
	}

	const project = normalizeProjectPath(
		requireNonEmptyString(input.project, "project", "OnCommit 触发")
	);
	if (project.length === 0) throw validation("trigger.project 不能为空路径", "例如 demo/proj");
	const refRaw = requireNonEmptyString(input.ref, "ref", "OnCommit 触发");
	const ref = normalizeRef(refRaw);
	if (ref === "refs/heads/" || ref === "refs/tags/")
		throw validation(
			`trigger.ref 缺少分支或 tag 名：${JSON.stringify(refRaw)}`,
			"例如 main、refs/heads/main、refs/tags/v1.0.0"
		);

	let commit: string | undefined;
	if (input.commit !== undefined) {
		commit = requireNonEmptyString(input.commit, "commit", "OnCommit 触发").trim();
	} else if (!ref.startsWith("refs/heads/") && !ref.startsWith("refs/tags/")) {
		throw validation(
			`trigger.ref="${refRaw}" 缺省 commit 时只支持 refs/heads/* 或 refs/tags/* 的 head 反查`,
			"其他 ref（如 refs/pull/…）请显式传 trigger.commit"
		);
	}

	return { kind: "onCommit", project, ref, commit, job, reason, params };
}

/** 与 attachments/upload.ts 的 encodePathSegment 同口径：补编码 `!'()*` 以过出站路径白名单。 */
function encodePathSegments(path: string): string {
	return path
		.split("/")
		.filter((segment) => segment.length > 0)
		.map((segment) =>
			encodeURIComponent(segment).replace(
				/[!'()*]/g,
				(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
			)
		)
		.join("/");
}

async function resolveProjectId(cli: OneDevClient, project: string): Promise<number> {
	const raw = await cli.get<unknown>(`/projects/ids/${encodePathSegments(project)}`);
	const id = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isInteger(id) || id <= 0)
		throw new OneDevError(
			`trigger: 项目 "${project}" 的 id 解析失败（收到 ${JSON.stringify(raw)}）`,
			undefined,
			false,
			{
				code: "UPSTREAM",
				hint: "确认 project 是完整 flat projectPath（如 demo/proj），且当前账号可访问",
			}
		);
	return id;
}

async function resolveRefHead(cli: OneDevClient, projectId: number, ref: string): Promise<string> {
	const heads = "refs/heads/";
	const tags = "refs/tags/";
	const path = ref.startsWith(heads)
		? `/repositories/${projectId}/branches/${encodePathSegments(ref.slice(heads.length))}`
		: `/repositories/${projectId}/tags/${encodePathSegments(ref.slice(tags.length))}`;
	const response = await cli.get<{ commitHash?: unknown }>(path);
	if (typeof response?.commitHash !== "string" || response.commitHash.trim().length === 0)
		throw new OneDevError(`trigger: ${ref} 的 head 响应缺少 commitHash`, undefined, false, {
			code: "UPSTREAM",
			hint: "请显式传 trigger.commit，或确认 ref 在项目里存在",
		});
	return response.commitHash;
}

function toBuildId(raw: unknown): number {
	const id = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isInteger(id) || id <= 0)
		throw new OneDevError(
			`trigger: 服务端返回的构建 id 非法（收到 ${JSON.stringify(raw)}）`,
			undefined,
			false,
			{ code: "UPSTREAM", hint: "POST /job-runs 应返回 build id（Long）" }
		);
	return id;
}

/**
 * 触发构建（pi-onedev#264）：`POST /job-runs`，返回 `{buildId}`。
 *
 * - `pullRequestId` ⇒ `@type: JobRunOnPullRequest`（不查 project/ref；PR merge preview）；
 * - 否则 ⇒ `@type: JobRunOnCommit`：`project` 路径换 `projectId`；`commit` 缺省按
 *   `refs/heads/*` / `refs/tags/*` 反查 head。
 */
export async function triggerBuild(
	cli: OneDevClient,
	trigger: ParsedTrigger
): Promise<TriggerBuildResult> {
	let raw: unknown;
	if (trigger.kind === "onPullRequest") {
		raw = await cli.post("/job-runs", {
			"@type": "JobRunOnPullRequest",
			pullRequestId: trigger.pullRequestId,
			jobName: trigger.job,
			params: trigger.params,
			reason: trigger.reason,
		});
	} else {
		const projectId = await resolveProjectId(cli, trigger.project);
		const commitHash = trigger.commit ?? (await resolveRefHead(cli, projectId, trigger.ref));
		raw = await cli.post("/job-runs", {
			"@type": "JobRunOnCommit",
			projectId,
			commitHash,
			refName: trigger.ref,
			jobName: trigger.job,
			params: trigger.params,
			reason: trigger.reason,
		});
	}
	return { buildId: toBuildId(raw) };
}
