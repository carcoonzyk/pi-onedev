/**
 * #5 unified single-op brief contract: issues create/get/update/close/reopen
 * and comments add all carry {ref, number, id, state?, title?, urlHint,
 * webUrl, oneLiner}; webUrl is an ABSOLUTE clickable URL derived from the
 * account server base; batch results[] success elements are the same shape
 * (batch/single 同构). Legacy {id, hygiene}/{number,fromState,toState}/
 * {id,issue} fields stay intact (只增不删).
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { startBusinessClient, stopServer } from "./support/business-runtime-fixture.js";

type Client = InstanceType<typeof import("../dist/client.js")["DirectOneDevClient"]>;

const { DirectOneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const issuesOps = await import(new URL("../dist/issues.js", import.meta.url).pathname);
const commentsOps = await import(new URL("../dist/comments.js", import.meta.url).pathname);

/** Wire shape served by the mock: project 7 = demo/proj, existing issue #3 (internal id 10). */
const WIRE_3 = { id: 10, number: 3, title: "mock issue", state: "Open", projectId: 7 };
/** Wire returned after a simulated create (POST -> bare id 55). */
const WIRE_NEW = { id: 55, number: 9, title: "新标题", state: "Open", projectId: 7 };

function makeMock(
	opts: { createdWire404?: boolean; issueState?: string } = {}
): Promise<{ server: http.Server }> {
	const issue3 = { ...WIRE_3, state: opts.issueState ?? WIRE_3.state };
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const reply = (code: number, body: unknown) => {
			res.writeHead(code, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		const raw = (code: number, text: string) => {
			res.writeHead(code, { "content-type": "text/plain" });
			res.end(text);
		};
		if (!req.headers.authorization || req.headers.authorization === "Basic Og==") {
			reply(401, { error: "unauthorized" });
			return;
		}
		if (url.pathname === "/~api/users/me") {
			reply(200, { id: 1, name: "alice" });
			return;
		}
		if (url.pathname === "/~api/projects/7") {
			reply(200, { id: 7, path: "demo/proj", name: "proj" });
			return;
		}
		if (url.pathname === "/~api/issues" && req.method === "GET") {
			reply(200, [issue3]);
			return;
		}
		if (url.pathname === "/~api/issues" && req.method === "POST") {
			raw(200, "55"); // OneDev returns the bare new internal id
			return;
		}
		if (url.pathname === "/~api/issues/55") {
			if (opts.createdWire404) {
				reply(404, {});
				return;
			}
			reply(200, WIRE_NEW);
			return;
		}
		if (url.pathname === "/~api/issues/10") {
			reply(200, issue3);
			return;
		}
		if (url.pathname === "/~api/issues/10/fields" && req.method === "GET") {
			reply(200, {});
			return;
		}
		if (
			(url.pathname === "/~api/issues/10/title" ||
				url.pathname === "/~api/issues/10/description" ||
				url.pathname === "/~api/issues/10/state-transitions") &&
			req.method === "POST"
		) {
			raw(200, "");
			return;
		}
		if (url.pathname === "/~api/issue-comments" && req.method === "POST") {
			raw(200, "77");
			return;
		}
		reply(404, {});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server })));
}

async function withMock<T>(
	fn: (cli: Client, base: string) => Promise<T>,
	opts: { createdWire404?: boolean; issueState?: string } = {}
): Promise<T> {
	const { server } = await makeMock(opts);
	try {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("mock server not ready");
		const base = `http://127.0.0.1:${address.port}`;
		const cli = (await startBusinessClient({ server: base })) as unknown as Client;
		return await fn(cli, base);
	} finally {
		await stopServer(server);
	}
}

/** Shared brief-shape assertions (single ops AND batch elements). */
function expectBriefShape(
	b: Record<string, unknown>,
	opts: { base: string; webPath?: string }
): void {
	expect(b.ref).toBe("demo/proj#".concat(String(b.number)));
	expect(b.urlHint).toBe(b.ref);
	expect(typeof b.number).toBe("number");
	expect(typeof b.id).toBe("number");
	expect(typeof b.oneLiner).toBe("string");
	expect((b.oneLiner as string).startsWith(`[${String(b.ref)} `)).toBe(true);
	// webUrl must be an absolute clickable URL on the configured server
	expect(typeof b.webUrl).toBe("string");
	const u = new URL(b.webUrl as string);
	expect(u.protocol).toMatch(/^https?:$/);
	expect(b.webUrl).toBe(`${opts.base}/${opts.webPath ?? "demo/proj"}`);
}

describe("#5 unified single-op brief", () => {
	it("createIssue: brief fields + legacy {id, hygiene} preserved", async () => {
		await withMock(async (cli, base) => {
			const r = (await issuesOps.createIssue(cli, {
				projectId: 7,
				title: "新标题",
			})) as Record<string, unknown>;
			expect(r.id).toBe(55); // legacy
			expect(r.hygiene).toBeUndefined(); // clean input stays clean
			expectBriefShape(r, { base });
			expect(r.number).toBe(9);
			expect(r.state).toBe("Open");
			expect(r.title).toBe("新标题");
			expect(r.oneLiner).toBe("[demo/proj#9 🔵] 新标题");
		});
	});

	it("createIssue: degradation keeps legacy shape when post-create fetch fails", async () => {
		await withMock(
			async (cli) => {
				const r = (await issuesOps.createIssue(cli, {
					projectId: 7,
					title: "修复\\n换行",
				})) as Record<string, unknown>;
				expect(r.id).toBe(55);
				expect(r.ref).toBeUndefined();
				expect(Array.isArray(r.hygiene)).toBe(true); // hygiene notice still delivered
			},
			{ createdWire404: true }
		);
	});

	it("getIssue: brief carries canonical ref + absolute webUrl", async () => {
		await withMock(async (cli, base) => {
			const full = (await issuesOps.getIssue(cli, "demo/proj#3")) as Record<string, unknown>;
			const op = (await issuesOps.issueOpBrief(cli, full as never)) as unknown as Record<
				string,
				unknown
			>;
			expectBriefShape(op, { base });
			expect(op.number).toBe(3);
			expect(op.state).toBe("Open");
			expect(op.title).toBe("mock issue");
		});
	});

	it("updateIssue: brief reflects new title, updated[] kept", async () => {
		await withMock(async (cli, base) => {
			const r = (await issuesOps.updateIssue(cli, "demo/proj#3", {
				title: "改后标题",
			})) as Record<string, unknown>;
			expect(r.updated).toEqual(["title"]);
			expect(r.title).toBe("改后标题"); // brief title = AFTER the edit
			expectBriefShape(r, { base });
			expect(r.number).toBe(3);
		});
	});

	it("closeIssue: oneLiner [ref ✅ Open->Closed] + brief.state=Closed", async () => {
		await withMock(async (cli, base) => {
			// vNext D.2: batch signature — the success element keeps the #5 brief shape.
			const batch = await issuesOps.closeIssue(cli, ["demo/proj#3"], { comment: "done" });
			expect(batch.succeeded).toBe(1);
			const r = batch.results[0] as Record<string, unknown>;
			expect(r.fromState).toBe("Open"); // legacy
			expect(r.toState).toBe("Closed"); // legacy
			expect(r.number).toBe(3); // legacy
			expectBriefShape(r, { base });
			expect(r.id).toBe(10);
			expect(r.state).toBe("Closed");
			expect(r.title).toBe("mock issue");
			expect(r.oneLiner).toBe("[demo/proj#3 ✅ Open->Closed] mock issue");
		});
	});

	it("reopenIssue: oneLiner [ref 🔵 Closed->Open] + brief.state=Open", async () => {
		await withMock(
			async (cli, base) => {
				const r = (await issuesOps.reopenIssue(cli, "demo/proj#3")) as Record<string, unknown>;
				expect(r.fromState).toBe("Closed");
				expect(r.toState).toBe("Open");
				expectBriefShape(r, { base });
				expect(r.oneLiner).toBe("[demo/proj#3 🔵 Closed->Open] mock issue");
			},
			{ issueState: "Closed" }
		);
	});

	it("addComment: brief describes the TARGET issue; legacy {id, issue} kept", async () => {
		await withMock(async (cli, base) => {
			const r = (await commentsOps.addComment(cli, {
				ref: "demo/proj#3",
				content: "看这里",
			})) as Record<string, unknown>;
			expect(r.id).toBe(77); // comment id (legacy)
			expect(r.issue).toBe(3); // issue number (legacy)
			expectBriefShape(r, { base });
			expect(r.number).toBe(3);
			expect(r.title).toBe("mock issue");
			expect(r.oneLiner).toBe("[demo/proj#3 🔵] mock issue");
		});
	});
});

describe("#5 batch/single 同构 (batch results[] elements carry the same brief)", () => {
	it("createIssuesBatch success element has brief fields", async () => {
		await withMock(async (cli, base) => {
			const batch = (await issuesOps.createIssuesBatch(
				cli,
				"demo/proj",
				[{ title: "批量A" }],
				async () => ({
					id: 7,
					path: "demo/proj",
				})
			)) as { results: Record<string, unknown>[] };
			expect(batch.results[0].ok).toBe(true);
			expect(batch.results[0].project).toBe("demo/proj"); // legacy
			expectBriefShape(batch.results[0], { base });
		});
	});

	it("updateIssuesBatch success element has brief fields", async () => {
		await withMock(async (cli, base) => {
			const batch = (await issuesOps.updateIssuesBatch(cli, [
				{ ref: "demo/proj#3", title: "批改" },
			])) as { results: Record<string, unknown>[] };
			const el = batch.results[0];
			expect(el.ok).toBe(true);
			expect(el.ref).toBe("demo/proj#3"); // input echo preserved
			expect(el.title).toBe("批改");
			expectBriefShape(el, { base });
		});
	});

	it("addCommentsBatch success element has brief fields", async () => {
		await withMock(async (cli, base) => {
			const batch = (await commentsOps.addCommentsBatch(cli, [
				{ ref: "demo/proj#3", content: "批评论" },
			])) as { results: Record<string, unknown>[] };
			const el = batch.results[0];
			expect(el.ok).toBe(true);
			expect(el.id).toBe(77); // comment id (legacy)
			expectBriefShape(el, { base });
		});
	});
});
