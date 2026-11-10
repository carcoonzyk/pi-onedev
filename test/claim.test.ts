/**
 * Unit tests for the claim anti-race path (SPEC 验收 3: claim 冲突路径).
 * A local mock HTTP server simulates the OneDev endpoints involved:
 *   GET  /~api/users/me
 *   GET  /~api/issues?query=...        (number resolution)
 *   GET/POST /~api/issues/{id}/fields  ("Assignees" field)
 *   GET  /~api/issues/{id}/changes     (conflict provenance)
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { stopServer, withUdsClient } from "./support/business-runtime-fixture.js";

const { DirectOneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const { claimIssue } = await import(new URL("../dist/assignees.js", import.meta.url).pathname);

interface MockState {
	assignees: string[] | null;
	flipOnPost?: string[];
	/** R2 #12: from the 2nd GET /fields on, report these assignees instead (pre-set snapshot race). */
	flipOnSecondGet?: string[];
	lastAssigneeChanger?: string;
}

/** Build a mock OneDev server. `state` is shared and mutable. */
function makeMock(state: MockState): Promise<{
	server: http.Server;
	stats: () => { gets: number; posts: number };
}> {
	let gets = 0;
	let posts = 0;
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const reply = (code: number, body: unknown) => {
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
				gets += 1;
				const effective =
					state.flipOnSecondGet !== undefined && gets >= 2
						? state.flipOnSecondGet
						: state.assignees;
				const f = { Type: "Bug", Priority: "Normal", Assignees: effective };
				reply(200, f);
				return;
			}
			if (req.method === "POST") {
				posts += 1;
				let body = "";
				req.on("data", (c) => {
					body += c;
				});
				req.on("end", () => {
					const parsed = JSON.parse(body || "{}") as { Assignees?: string[] | null };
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
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve({ server, stats: () => ({ gets, posts }) }))
	);
}

async function withMock<T>(
	state: MockState,
	fn: (
		cli: InstanceType<typeof DirectOneDevClient>,
		stats: () => { gets: number; posts: number }
	) => Promise<T>
): Promise<T> {
	const { server, stats } = await makeMock(state);
	try {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("mock server not ready");
		// 端口注入 = 真实 UDS 客户端（真 daemon + 配置指向这台假上游）；业务断言一行未改。
		return await withUdsClient({ server: `http://127.0.0.1:${address.port}` }, (cli) =>
			fn(cli as unknown as InstanceType<typeof DirectOneDevClient>, stats)
		);
	} finally {
		await stopServer(server);
	}
}

describe("claimIssue anti-race path", () => {
	it("succeeds on an unassigned issue (set + verified readback)", async () => {
		const result = await withMock({ assignees: null }, (cli) => claimIssue(cli, { ref: "proj#1" }));
		expect(result.claimed).toBe(true);
		expect(result.reason).toBe("assigned");
		expect(result.user).toBe("alice");
	});

	it("is idempotent when already assigned to yourself", async () => {
		const result = await withMock({ assignees: ["alice"] }, (cli) =>
			claimIssue(cli, { ref: "proj#1" })
		);
		expect(result.claimed).toBe(true);
		expect(result.reason).toBe("already-yours");
	});

	it("reports conflict (holder + since) when someone else holds it", async () => {
		const result = await withMock({ assignees: ["bob"], lastAssigneeChanger: "bob" }, (cli) =>
			claimIssue(cli, { ref: "proj#1" })
		);
		expect(result.claimed).toBe(false);
		expect(result.reason).toBe("conflict");
		expect(result.conflict.holder).toBe("bob");
		expect(result.conflict.since).toBe("2026-08-22T09:30:00Z");
	});

	it("detects the race lost between check and verify (readback mismatch)", async () => {
		const result = await withMock({ assignees: null, flipOnPost: ["carol"] }, (cli) =>
			claimIssue(cli, { ref: "proj#1" })
		);
		expect(result.claimed).toBe(false);
		expect(result.reason).toBe("conflict");
		expect(String(result.conflict.holder)).toMatch(/carol/);
	});

	it("supports an explicit user override", async () => {
		const result = await withMock({ assignees: null }, (cli) =>
			claimIssue(cli, { ref: "proj#1", user: "dave" })
		);
		expect(result.claimed).toBe(true);
		expect(result.user).toBe("dave");
	});

	// R2 #12: TOCTOU guard — pre-set snapshot re-check.
	it("refuses to write when the pre-set snapshot shows a concurrent claim (no POST)", async () => {
		let stats: { gets: number; posts: number } = { gets: 0, posts: 0 };
		const result = await withMock({ assignees: null, flipOnSecondGet: ["bob"] }, async (cli, s) => {
			const r = await claimIssue(cli, { ref: "proj#1" });
			stats = s();
			return r;
		});
		expect(result.claimed).toBe(false);
		expect(result.reason).toBe("conflict");
		expect(result.conflict?.holder).toBe("bob");
		// the write must NEVER have been attempted
		expect(stats.posts).toBe(0);
	});

	it("writes normally when both checks see an empty assignee list", async () => {
		let stats: { gets: number; posts: number } = { gets: 0, posts: 0 };
		const result = await withMock({ assignees: null }, async (cli, s) => {
			const r = await claimIssue(cli, { ref: "proj#1" });
			stats = s();
			return r;
		});
		expect(result.claimed).toBe(true);
		expect(result.reason).toBe("assigned");
		// first check + pre-set snapshot + verify readback
		expect(stats.gets).toBe(3);
		expect(stats.posts).toBe(1);
	});
});
