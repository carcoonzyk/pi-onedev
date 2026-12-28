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
import type { Build, Project } from "./types.js";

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

/** Parsed build log stream: final/initial status plus plain-text log lines. */
export interface ParsedBuildLog {
	/** Last status frame seen in the stream (e.g. "SUCCESSFUL"), if any. */
	status?: string;
	/** One entry per JobLogEntryEx frame; styled message segments joined per line. */
	lines: string[];
}

/**
 * Decode the `/streaming/build-logs/{id}` binary framing into text.
 * Defensive against truncation (partial frames are dropped) and absurd
 * lengths (a frame claiming more bytes than remain ends parsing).
 */
export function parseBuildLogStream(buf: ArrayBuffer): ParsedBuildLog {
	const view = new DataView(buf);
	const bytes = new Uint8Array(buf);
	const decoder = new TextDecoder("utf-8", { fatal: false });
	let pos = 0;
	const out: ParsedBuildLog = { lines: [] };
	while (pos + 4 <= bytes.length) {
		const len = view.getInt32(pos, false);
		pos += 4;
		if (len < 0) {
			const n = Math.min(-len, bytes.length - pos);
			out.status = decoder.decode(bytes.subarray(pos, pos + n));
			pos += n;
			continue;
		}
		if (len > bytes.length - pos) break;
		try {
			const entry = JSON.parse(decoder.decode(bytes.subarray(pos, pos + len))) as {
				messages?: { text?: string }[];
			};
			const line = (entry.messages ?? []).map((m) => m.text ?? "").join("");
			out.lines.push(line);
		} catch {
			// Non-JSON payload frame: skip rather than fail the whole log.
		}
		pos += len;
	}
	return out;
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
