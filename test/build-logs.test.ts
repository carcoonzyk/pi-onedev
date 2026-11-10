/**
 * R3 补验 A — build logs endpoint anchoring. OneDev 16.5.x source evidence:
 * - BuildLogStreamResource.java: @Path("/streaming/build-logs") + @Path("/{buildId}")
 *   GET downloadLog -> StreamingOutput; BuildResource (@Path("/builds")) has NO
 *   /{buildId}/log route, so offset/count slicing never existed on the wire.
 * - Framing (downloadLog/writeStatus/writeEntry): each frame is
 *   `[int32 big-endian length][payload]` where
 *     length < 0 : build status name, |length| UTF-8 bytes (writeStatus)
 *     length > 0 : one JSON JobLogEntryEx {date, messages:[{style,text}]} (writeEntry)
 *     length = 0 : keepalive while a running build has no new entries (writeInt(os, 0))
 * - MAX_LOG_ENTRIES = 1000: the initial snippet is read REVERSELY (last ≤1000
 *   entries) — long logs are head-truncated SERVER-side; no client remedy.
 * These tests pin the plugin decoder to that contract.
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";

type Client = InstanceType<typeof import("../dist/client.js")["DirectOneDevClient"]>;

const { DirectOneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const buildsOps = await import(new URL("../dist/builds.js", import.meta.url).pathname);

/** Frame builders mirroring BuildLogStreamResource#writeInt/writeStatus/writeEntry. */
function frame(payload: Buffer | string): Buffer {
	const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
	const head = Buffer.alloc(4);
	head.writeInt32BE(body.length, 0);
	return Buffer.concat([head, body]);
}
function statusFrame(name: string): Buffer {
	const body = Buffer.from(name, "utf8");
	const head = Buffer.alloc(4);
	head.writeInt32BE(-body.length, 0);
	return Buffer.concat([head, body]);
}
function entryFrame(text: string): Buffer {
	return frame(JSON.stringify({ date: "09:30:01", messages: [{ style: "", text }] }));
}

describe("#補驗A parseBuildLogStream framing anchors", () => {
	it("decodes status frames (<0), JSON entry frames (>0), and skips keepalives (=0)", () => {
		const buf = Buffer.concat([
			statusFrame("RUNNING"),
			entryFrame("step one"),
			Buffer.alloc(4), // keepalive writeInt(os, 0)
			entryFrame("step two"),
			statusFrame("SUCCESSFUL"), // finished builds end with the final status
		]);
		const parsed = buildsOps.parseBuildLogStream(
			buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
		);
		expect(parsed.status).toBe("SUCCESSFUL"); // last status wins
		expect(parsed.lines).toEqual(["step one", "step two"]);
	});

	it("is defensive: truncated trailing frame is dropped, non-JSON payload skipped", () => {
		const good = entryFrame("kept");
		const bogusLen = Buffer.alloc(4);
		bogusLen.writeInt32BE(500, 0); // claims more bytes than remain -> stop parsing
		const notJson = frame("<<<not json>>>"); // skipped rather than failing the log
		const buf = Buffer.concat([good, notJson, bogusLen, entryFrame("unreachable")]);
		const parsed = buildsOps.parseBuildLogStream(
			buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
		);
		expect(parsed.lines).toEqual(["kept"]);
	});

	it("getBuildLogs hits /streaming/build-logs/{id} and renders [status] + lines", async () => {
		let seenPath = "";
		const server = http.createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://mock");
			seenPath = url.pathname;
			if (!req.headers.authorization) {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			if (/^\/~api\/streaming\/build-logs\/\d+$/.test(url.pathname)) {
				const body = Buffer.concat([statusFrame("SUCCESSFUL"), entryFrame("compile ok")]);
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.end(body);
				return;
			}
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unmocked" }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const address = server.address();
			if (address === null || typeof address === "string") throw new Error("mock not ready");
			const cli = new DirectOneDevClient({
				name: "tester",
				server: `http://127.0.0.1:${address.port}`,
				token: "mock-token-abcdef123456",
			});
			const out = await buildsOps.getBuildLogs(cli, 42);
			expect(seenPath).toBe("/~api/streaming/build-logs/42");
			expect(out).toBe("[status: SUCCESSFUL]\ncompile ok");
		} finally {
			server.close();
		}
	});

	it("error responses still surface the plain-text body even on the binary path", async () => {
		const server = http.createServer((_req, res) => {
			// Binary endpoints answer errors as text; the client must read the
			// body it deliberately skipped for binary:true.
			res.writeHead(403, { "content-type": "text/plain" });
			res.end("no permission to access build log");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const address = server.address();
			if (address === null || typeof address === "string") throw new Error("mock not ready");
			const cli = new DirectOneDevClient({
				name: "tester",
				server: `http://127.0.0.1:${address.port}`,
				token: "mock-token-abcdef123456",
			});
			await expect(buildsOps.getBuildLogs(cli, 7)).rejects.toThrow(/HTTP 403.*no permission/s);
		} finally {
			server.close();
		}
	});
});
