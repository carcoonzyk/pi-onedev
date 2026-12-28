/**
 * onedev_builds ops: list / get / logs. (OneDev-specific; no gitea equivalent.)
 *
 * GET /builds?offset&count&query=...      (same query language family)
 * GET /builds/{id}
 * GET /streaming/build-logs/{buildId}     (R3 补验 A: the log endpoint verified
 *                                          against OneDev 16.5.x source —
 *                                          BuildLogStreamResource.java, @Path
 *                                          "/streaming/build-logs"; BuildResource
 *                                          has NO /{buildId}/log route, and the
 *                                          live instance answers that path with a
 *                                          bare "HTTP 404 Not Found".)
 *
 * Log stream wire format (BuildLogStreamResource#downloadLog): a sequence of
 * frames, each `[int32 big-endian length][payload]`:
 *   - length < 0 : build status name, |length| ASCII bytes (e.g. "SUCCESSFUL")
 *   - length > 0 : one JSON JobLogEntryEx ({date, messages:[{style,text}]})
 *   - length = 0 : keepalive while a running build has no new entries
 * The server keeps the connection open for running builds; for finished builds
 * it writes initial status + entries + final status and closes.
 *
 * Server-side truncation: BuildLogStreamResource.MAX_LOG_ENTRIES = 1000 — the
 * initial snippet is read REVERSELY (last ≤1000 entries), so longer logs arrive
 * head-truncated by the server itself; the endpoint has no offset/count params,
 * so there is no client-side remedy (documented limitation).
 */

import type { OneDevClient } from "./client.js";
import { type BuildBrief, briefBuild } from "./format.js";
import type { ListCompleteness } from "./list-envelope.js";
import { resolveProject } from "./projects.js";
import { OneDevError } from "./runtime/error.js";
import { type ParsedBuildLog, parseBuildLogStream } from "./runtime/log-frames.js";
import type { Build, Project } from "./types.js";

export { type ParsedBuildLog, parseBuildLogStream };

/**
 * 构建列表（pi-onedev#112）：返回体带完整性三件套 `{returned, truncated, nextOffset}`
 * （改造前是裸数组：调用方只能靠数长度猜“是不是全集”）。
 */
export interface BuildListResult extends ListCompleteness {
	builds: BuildBrief[];
}

/**
 * `GET /builds` 行只带 `projectId`（Hibernate 序列化把 `@ManyToOne` 降级为 `<field>Id`）。
 * 按 distinct projectId 反查 `GET /projects/{id}` 填 `projectPath`；单次调用内去重，
 * 不跨调用缓存（pi-onedev#259）。
 */
async function resolveProjectPaths(
	cli: OneDevClient,
	builds: readonly Build[]
): Promise<Map<number, string>> {
	const ids = [
		...new Set(builds.map((b) => b.projectId).filter((id): id is number => typeof id === "number")),
	];
	const paths = new Map<number, string>();
	for (const id of ids) {
		const project = await cli.get<Project>(`/projects/${id}`);
		if (typeof project.path === "string" && project.path.length > 0) paths.set(id, project.path);
	}
	return paths;
}

function briefWithPath(build: Build, paths: ReadonlyMap<number, string>): BuildBrief {
	const path = build.projectId === undefined ? null : (paths.get(build.projectId) ?? null);
	return briefBuild(build, path);
}

export async function listBuilds(
	cli: OneDevClient,
	params: { query?: string; limit?: number } = {}
): Promise<BuildListResult> {
	const paged = await cli.getPagedResult<Build>(
		"/builds",
		params.query ? { query: params.query } : {},
		params.limit ?? 50
	);
	const paths = await resolveProjectPaths(cli, paged.items);
	return { ...paged.completeness, builds: paged.items.map((b) => briefWithPath(b, paths)) };
}

export async function getBuild(cli: OneDevClient, buildId: number): Promise<BuildBrief> {
	const build = await cli.get<Build>(`/builds/${buildId}`);
	const paths = await resolveProjectPaths(cli, [build]);
	return briefWithPath(build, paths);
}

/**
 * Full build log as plain text (one line per log entry). OneDev's streaming
 * endpoint supports neither offset nor count — the whole log comes back in one
 * shot for finished builds, so there is nothing to slice client-side.
 */
export async function getBuildLogs(cli: OneDevClient, buildId: number): Promise<string> {
	const buf = (await cli.request("GET", `/streaming/build-logs/${buildId}`, {
		binary: true,
	})) as ArrayBuffer;
	const parsed = parseBuildLogStream(buf);
	const header = parsed.status ? `[status: ${parsed.status}]\n` : "";
	return header + parsed.lines.join("\n");
}

/** OneDev FileResponse（GET /repositories/{id}/files）。 */
interface FileResponse {
	path?: string;
	sha?: string;
	base64Content?: string;
	size?: number;
	isPartial?: boolean;
}

/** 规范化 buildspec YAML 里 `jobs:` 段的一个 job（description 可选，规范化 YAML 未必带）。 */
export interface JobBrief {
	name: string;
	description?: string;
}

export interface BuildJobsResult {
	project: string;
	ref: string;
	jobs: JobBrief[];
}

function unquoteScalar(raw: string): string {
	const value = raw.trim();
	if (value.length >= 2) {
		const first = value[0];
		const last = value[value.length - 1];
		if (
			(first === String.fromCharCode(34) || first === String.fromCharCode(39)) &&
			last === first
		) {
			return value.slice(1, -1);
		}
	}
	return value;
}

/**
 * 从 `POST /tod/check-build-spec` 规范化后的 YAML 扫 `jobs[].name`（不引 YAML 依赖）。
 * 只认顶层 `jobs:` 段里与首个序列项同缩进的条目；嵌套序列（steps / triggers 等）更深，
 * 不计入。`jobs: []` / 空段 ⇒ 空数组。
 */
export function parseJobNames(yaml: string): JobBrief[] {
	const lines = yaml.split(/\r?\n/);
	const jobs: JobBrief[] = [];
	let inJobs = false;
	let itemIndent: number | null = null;
	let current: JobBrief | null = null;
	const flush = (): void => {
		if (current !== null && current.name.length > 0) jobs.push(current);
		current = null;
	};
	for (const raw of lines) {
		if (!inJobs) {
			if (/^jobs:\s*\[\s*\]\s*$/.test(raw)) return [];
			if (/^jobs:\s*$/.test(raw)) inJobs = true;
			continue;
		}
		if (/^[A-Za-z0-9_"'-]/.test(raw) && !raw.startsWith("-")) {
			flush();
			break;
		}
		const seq = raw.match(/^(\s*)-\s*(.*)$/);
		if (seq !== null) {
			const indent = seq[1].length;
			if (itemIndent === null) itemIndent = indent;
			if (indent === itemIndent) {
				flush();
				current = { name: "" };
				const inline = seq[2].match(/^name:\s*(.*)$/);
				if (inline !== null) current.name = unquoteScalar(inline[1]);
			}
			continue;
		}
		if (current === null || itemIndent === null) continue;
		const indent = raw.match(/^(\s*)/)?.[1].length ?? 0;
		if (indent <= itemIndent) continue;
		const nameMatch = raw.match(/^\s*name:\s*(.*)$/);
		if (nameMatch !== null && current.name.length === 0) {
			current.name = unquoteScalar(nameMatch[1]);
			continue;
		}
		const descMatch = raw.match(/^\s*description:\s*(.*)$/);
		if (descMatch !== null && current.description === undefined) {
			const description = unquoteScalar(descMatch[1]);
			if (description.length > 0) current.description = description;
		}
	}
	flush();
	return jobs;
}

/**
 * 列项目可用 job 名（pi-onedev#260）：files(base64) → 解码 →
 * POST /tod/check-build-spec 规范化 → 扫 jobs[].name。ref 缺省走项目默认分支；
 * 无 `.onedev-buildspec.yml` ⇒ NOT_FOUND。
 */
export async function listBuildJobs(
	cli: OneDevClient,
	params: { project: string; ref?: string }
): Promise<BuildJobsResult> {
	const project = await resolveProject(cli, params.project);
	let ref = params.ref;
	if (ref === undefined || ref.length === 0) {
		const branch = await cli.get<unknown>(`/repositories/${project.id}/default-branch`);
		if (typeof branch !== "string" || branch.length === 0) {
			throw new OneDevError(`项目 "${project.path}" 无默认分支`, 404, true, {
				code: "NOT_FOUND",
				hint: "仓库可能尚未初始化；显式传 jobs.ref 指定分支/标签后重试",
			});
		}
		ref = branch;
	}
	let file: FileResponse;
	try {
		file = await cli.get<FileResponse>(`/repositories/${project.id}/files`, {
			revision: ref,
			file: ".onedev-buildspec.yml",
		});
	} catch (err) {
		if (err instanceof OneDevError && err.status === 404) {
			throw new OneDevError(`该项目无 \`.onedev-buildspec.yml\`（ref: ${ref}）`, 404, true, {
				code: "NOT_FOUND",
				hint: `在 ${ref} 添加 .onedev-buildspec.yml 后再列 job 名`,
			});
		}
		throw err;
	}
	if (typeof file.base64Content !== "string") {
		throw new OneDevError("files 端点未返回 base64Content（服务端契约变化）", undefined, true, {
			code: "UPSTREAM",
		});
	}
	const spec = Buffer.from(file.base64Content, "base64").toString("utf8");
	const normalized = await cli.request("POST", "/tod/check-build-spec", {
		query: { project: project.path },
		body: spec,
		contentType: "text/plain",
	});
	if (typeof normalized !== "string") {
		throw new OneDevError("check-build-spec 未返回规范化 YAML 文本", undefined, true, {
			code: "UPSTREAM",
		});
	}
	return { project: project.path, ref, jobs: parseJobNames(normalized) };
}

/** wait 形状的默认/上限超时秒数（#254；越界零 HTTP VALIDATION）。 */
export const WAIT_TIMEOUT_DEFAULT_SEC = 300;
export const WAIT_TIMEOUT_MAX_SEC = 1800;
/** rebuild 默认 reason（OneDev JobRerun.reason @NotEmpty）。 */
export const REBUILD_DEFAULT_REASON = "agent rebuild";

/** Build.Status 终态集（OneDev Build.java Status#isFinished）。 */
const TERMINAL_BUILD_STATUSES: ReadonlySet<string> = new Set([
	"FAILED",
	"CANCELLED",
	"TIMED_OUT",
	"SUCCESSFUL",
]);

function isTerminalBuildStatus(status: string | undefined): status is string {
	return status !== undefined && TERMINAL_BUILD_STATUSES.has(status);
}

export interface BuildShapeInput {
	buildId?: number;
	buildLogs?: boolean;
	wait?: boolean;
	waitTimeoutSec?: number;
	cancel?: boolean;
	rebuild?: boolean;
	reason?: string;
	query?: string;
	limit?: number;
}

export type ResolvedBuildCall =
	| { shape: "list" }
	| { shape: "get"; buildId: number }
	| { shape: "logs"; buildId: number }
	| { shape: "wait"; buildId: number; waitTimeoutSec: number }
	| { shape: "cancel"; buildId: number }
	| { shape: "rebuild"; buildId: number; reason: string };

function shapeValidation(message: string): OneDevError {
	return new OneDevError(
		`onedev_build 参数面校验失败：${message}（未发出任何请求）`,
		undefined,
		true,
		{
			code: "VALIDATION",
			hint: "子形状由取值表达：列表（空调用或仅 query/limit）/ buildId 单条 / buildLogs:true / wait:true(+waitTimeoutSec) / cancel:true / rebuild:true(+reason)；一次调用只许命中一个形状，列表键 query/limit 与任何非列表形状互斥，wait/cancel/rebuild 必须配合 buildId。",
		}
	);
}

/**
 * 列表键（query/limit）只属于列表形状：任何非列表形状（单条/日志/wait/cancel/rebuild）
 * 与 query/limit 同传 ⇒ 零 HTTP VALIDATION 并点名两侧（pi-onedev#250 返工 / #252）。
 */
function rejectListKeysForShape(label: string, params: BuildShapeInput): void {
	const listKeys: string[] = [];
	if (params.query !== undefined) listKeys.push("query");
	if (params.limit !== undefined) listKeys.push("limit");
	if (listKeys.length === 0) return;
	throw shapeValidation(
		`${label} 形状与列表键 ${listKeys.join("、")} 同传互斥（列表键 query/limit 只用于列表形状）`
	);
}

/**
 * 入参 → 唯一子形状（#252 判定口径 / #265）。零 HTTP：混形、缺 buildId、越界超时、
 * 游离键全在这里抛 VALIDATION，调用点必须在 makeClient() 之前调用。
 */
type ToggleShape = "wait" | "cancel" | "rebuild" | "buildLogs";

function selectedToggleShape(params: BuildShapeInput): ToggleShape | undefined {
	const selected: ToggleShape[] = [];
	if (params.wait === true) selected.push("wait");
	if (params.cancel === true) selected.push("cancel");
	if (params.rebuild === true) selected.push("rebuild");
	if (params.buildLogs === true) selected.push("buildLogs");
	if (selected.length > 1) {
		throw shapeValidation(`子形状互斥：${selected.join(" 与 ")} 不得同时传`);
	}
	return selected[0];
}

function assertModifiersMatchShape(shape: ToggleShape | undefined, params: BuildShapeInput): void {
	if (params.waitTimeoutSec !== undefined && shape !== "wait")
		throw shapeValidation("waitTimeoutSec 只用于 wait:true");
	if (params.reason !== undefined && shape !== "rebuild")
		throw shapeValidation("reason 只用于 rebuild:true");
}

function resolveWaitShape(buildId: number, timeoutRaw: number | undefined): ResolvedBuildCall {
	const timeout = timeoutRaw ?? WAIT_TIMEOUT_DEFAULT_SEC;
	if (!Number.isInteger(timeout) || timeout < 1 || timeout > WAIT_TIMEOUT_MAX_SEC) {
		throw shapeValidation(
			`waitTimeoutSec 越界：${String(timeout)}（合法范围 1..${String(WAIT_TIMEOUT_MAX_SEC)} 的整数）`
		);
	}
	return { shape: "wait", buildId, waitTimeoutSec: timeout };
}

function resolveRebuildShape(buildId: number, reasonRaw: string | undefined): ResolvedBuildCall {
	const reason = reasonRaw ?? REBUILD_DEFAULT_REASON;
	if (reason.trim().length === 0) throw shapeValidation("reason 不能为空字符串");
	return { shape: "rebuild", buildId, reason };
}

export function resolveBuildCall(params: BuildShapeInput): ResolvedBuildCall {
	const shape = selectedToggleShape(params);
	assertModifiersMatchShape(shape, params);
	if (shape === undefined) {
		if (params.buildId === undefined) return { shape: "list" };
		rejectListKeysForShape("buildId 单条", params);
		return { shape: "get", buildId: params.buildId };
	}
	if (shape === "buildLogs") {
		// 兼容既有行为：buildLogs 无 buildId 时仍走列表。
		if (params.buildId === undefined) return { shape: "list" };
		rejectListKeysForShape("buildLogs", params);
		return { shape: "logs", buildId: params.buildId };
	}
	if (params.buildId === undefined) throw shapeValidation(`${shape}:true 必须配合 buildId`);
	const buildId = params.buildId;
	rejectListKeysForShape(shape, params);
	if (shape === "wait") return resolveWaitShape(buildId, params.waitTimeoutSec);
	if (shape === "cancel") return { shape: "cancel", buildId };
	return resolveRebuildShape(buildId, params.reason);
}

/** wait 返回体（#254：不内嵌日志正文）。 */
export interface BuildWaitResult {
	status: string;
	timedOut: boolean;
	waitedSec: number;
}

function elapsedSec(started: number): number {
	return Math.max(0, Math.round(performance.now() - started)) / 1000;
}

function streamBrokenError(buildId: number, lastStatus: string | undefined): OneDevError {
	const detail = lastStatus === undefined ? "无 status 帧" : `最后 status=${lastStatus}`;
	return new OneDevError(
		`wait: build ${String(buildId)} 的日志流在终态帧前中断（${detail}）`,
		undefined,
		true,
		{
			code: "UPSTREAM",
			hint: "构建可能仍在运行；可重试 wait:true，或用 buildId 单条查询当前状态。",
		}
	);
}

/** 流传输失败但不是调用方取消 / HTTP 拒绝 ⇒ 统一归 UPSTREAM（流断是上游事实）。 */
function mapWaitFailure(err: unknown): OneDevError {
	if (err instanceof OneDevError) {
		if (err.status !== undefined || err.code === "CANCELLED" || err.code === "UPSTREAM") return err;
		if (err.cause?.code === "CANCELLED") return err;
		return new OneDevError(err.message, undefined, err.translated, {
			code: "UPSTREAM",
			hint: "日志流在终态帧前中断；可重试 wait:true。",
			...(err.cause === undefined ? {} : { cause: err.cause }),
		});
	}
	const detail = err instanceof Error ? err.message : String(err);
	return new OneDevError(`wait: build 日志流中断：${detail}`, undefined, true, {
		code: "UPSTREAM",
	});
}

/**
 * wait（#254）：GET /streaming/build-logs/{id} 阻塞到最终 status 帧。
 * 超时不是错误：中止流请求后回读 GET /builds/{id} 取当前 status。
 */
export async function waitBuild(
	cli: OneDevClient,
	buildId: number,
	timeoutSec: number = WAIT_TIMEOUT_DEFAULT_SEC
): Promise<BuildWaitResult> {
	const started = performance.now();
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutSec * 1000);
	try {
		const result = await cli.request("GET", `/streaming/build-logs/${String(buildId)}`, {
			statusStream: [...TERMINAL_BUILD_STATUSES],
			signal: controller.signal,
		});
		const status =
			typeof result === "object" &&
			result !== null &&
			typeof (result as { status?: unknown }).status === "string"
				? (result as { status: string }).status
				: undefined;
		if (!isTerminalBuildStatus(status)) throw streamBrokenError(buildId, status);
		return { status, timedOut: false, waitedSec: elapsedSec(started) };
	} catch (err) {
		if (!timedOut) throw mapWaitFailure(err);
		const brief = await getBuild(cli, buildId);
		return { status: brief.status ?? "UNKNOWN", timedOut: true, waitedSec: elapsedSec(started) };
	} finally {
		clearTimeout(timer);
	}
}

export interface BuildRebuildResult {
	buildId: number;
}

/** rebuild（#257）：POST /job-runs/rebuild（JobRerun{buildId,reason}）。 */
export async function rebuildBuild(
	cli: OneDevClient,
	buildId: number,
	reason: string = REBUILD_DEFAULT_REASON
): Promise<BuildRebuildResult> {
	await cli.post("/job-runs/rebuild", { buildId, reason });
	return { buildId };
}

export type BuildCancelResult = { canceled: false; status: string } | { canceled: true };

/** cancel（#257）：先 GET /builds/{id} 判 finished；未结束才 DELETE /job-runs/{id}（异步）。 */
export async function cancelBuild(cli: OneDevClient, buildId: number): Promise<BuildCancelResult> {
	const build = await cli.get<Build>(`/builds/${String(buildId)}`);
	const status = build.status ?? "UNKNOWN";
	if (isTerminalBuildStatus(status)) return { canceled: false, status };
	await cli.del(`/job-runs/${String(buildId)}`);
	return { canceled: true };
}
