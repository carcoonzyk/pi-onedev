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
import type { Build } from "./types.js";

/**
 * 构建列表（pi-onedev#112）：返回体带完整性三件套 `{returned, truncated, nextOffset}`
 * （改造前是裸数组：调用方只能靠数长度猜“是不是全集”）。
 */
export interface BuildListResult extends ListCompleteness {
	builds: BuildBrief[];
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
	return { ...paged.completeness, builds: paged.items.map(briefBuild) };
}

export async function getBuild(cli: OneDevClient, buildId: number): Promise<BuildBrief> {
	return briefBuild(await cli.get<Build>(`/builds/${buildId}`));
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
