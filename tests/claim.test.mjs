/**
 * Unit tests for the claim anti-race path (SPEC 验收 3: claim 冲突路径).
 * A local mock HTTP server simulates the OneDev endpoints involved:
 *   GET  /~api/users/me
 *   GET  /~api/issues?query=...        (number resolution)
 *   GET/POST /~api/issues/{id}/fields  ("Assignees" field)
 *   GET  /~api/issues/{id}/changes     (conflict provenance)
 * Runs against built dist/ (`npm run build` first).
 */
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

const { OneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const { claimIssue } = await import(new URL("../dist/assignees.js", import.meta.url).pathname);

/**
 * Build a mock OneDev server. `state` is shared and mutable:
 * { assignees: string[]|null, flipOnPost: string[]|null }
 */
function makeMock(state) {
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, "http://mock");
		const reply = (code, body) => {
			res.writeHead(code, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (!req.headers.authorization || req.headers.authorization === "Basic Og==") {
			reply(401, { error: "unauthorized" });
			return;
		}
		if (url.pathname === "/~api/users/me") {
			reply(200, { id: 1, name: "alice" });
			return;
		}
		if (url.pathname === "/~api/issues" && req.method === "GET") {
			// number-resolution query; return one issue with internal id 10
			reply(200, [
				{
					id: 10,
					number: Number(url.searchParams.get("number")) || 1,
					title: "mock issue",
					state: "Open",
					projectId: 7,
				},
			]);
			return;
		}
		if (url.pathname === "/~api/issues/10/fields") {
			if (req.method === "GET") {
				const f = { Type: "Bug", Priority: "Normal", Assignees: state.assignees };
				reply(200, f);
				return;
			}
			if (req.method === "POST") {
				let body = "";
				req.on("data", (c) => {
					body += c;
				});
				req.on("end", () => {
					const parsed = JSON.parse(body || "{}");
					if ("Assignees" in parsed) {
						if (state.flipOnPost) {
							// simulate a racing actor winning between our check and readback
							state.assignees = state.flipOnPost;
						} else {
							state.assignees = parsed.Assignees === null ? [] : [].concat(parsed.Assignees);
						}
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end("");
				});
				return;
			}
		}
		if (url.pathname === "/~api/issues/10/changes" && req.method === "GET") {
			reply(200, [
				{ date: "2026-08-20T10:00:00Z", user: { name: "bob" }, comment: "unrelated" },
				{
					date: "2026-08-22T09:30:00Z",
					userName: state.lastAssigneeChanger ?? "bob",
					fields: { Assignees: state.assignees },
				},
			]);
			return;
		}
		reply(404, {});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server })));
}

async function withMock(state, fn) {
	const { server } = await makeMock(state);
	try {
		const port = server.address().port;
		const cli = new OneDevClient({
			name: "tester",
			server: `http://127.0.0.1:${port}`,
			token: "mock-token-abcdef123456",
		});
		return await fn(cli);
	} finally {
		server.close();
	}
}

test("claim succeeds on an unassigned issue (set + verified readback)", async () => {
	const result = await withMock({ assignees: null }, (cli) => claimIssue(cli, { ref: "proj#1" }));
	assert.equal(result.claimed, true);
	assert.equal(result.reason, "assigned");
	assert.equal(result.user, "alice");
});

test("claim is idempotent when already assigned to yourself", async () => {
	const result = await withMock({ assignees: ["alice"] }, (cli) =>
		claimIssue(cli, { ref: "proj#1" })
	);
	assert.equal(result.claimed, true);
	assert.equal(result.reason, "already-yours");
});

test("claim reports conflict (holder + since) when someone else holds it", async () => {
	const result = await withMock({ assignees: ["bob"], lastAssigneeChanger: "bob" }, (cli) =>
		claimIssue(cli, { ref: "proj#1" })
	);
	assert.equal(result.claimed, false);
	assert.equal(result.reason, "conflict");
	assert.equal(result.conflict.holder, "bob");
	assert.equal(result.conflict.since, "2026-08-22T09:30:00Z");
});

test("claim detects the race lost between check and verify (readback mismatch)", async () => {
	const result = await withMock({ assignees: null, flipOnPost: ["carol"] }, (cli) =>
		claimIssue(cli, { ref: "proj#1" })
	);
	assert.equal(result.claimed, false);
	assert.equal(result.reason, "conflict");
	assert.match(result.conflict.holder, /carol/);
});

test("claim supports an explicit user override", async () => {
	const result = await withMock({ assignees: null }, (cli) =>
		claimIssue(cli, { ref: "proj#1", user: "dave" })
	);
	assert.equal(result.claimed, true);
	assert.equal(result.user, "dave");
});
