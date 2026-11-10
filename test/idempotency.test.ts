/**
 * #6 close/reopen idempotency: when the target state is ALREADY current the op
 * returns an idempotent no-op success ({ref, noop: true, state, title,
 * urlHint} aligned with the #5 OpBrief) WITHOUT issuing a state-transition
 * POST; only genuine failures (auth / missing issue / permissions) error out
 * via the #4 three-tier wording. Live-probe evidence (pi-onedev#7): OneDev
 * itself answers redundant transitions with HTTP 200 + empty body, so no-op
 * detection is client-side. Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { startBusinessClient, stopServer } from "./support/business-runtime-fixture.js";

type Client = InstanceType<typeof import("../dist/client.js")["DirectOneDevClient"]>;
/** Minimal local shape (dist has no .d.ts); mirrors issues.ts TransitionResult. */
type TransitionResult = {
	ref: string;
	number: number;
	id?: number;
	state?: string;
	title?: string;
	urlHint: string;
	oneLiner: string;
	fromState?: string;
	toState: string;
	noop?: boolean;
};

const { DirectOneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const issuesOps = await import(new URL("../dist/issues.js", import.meta.url).pathname);

/** Mutable mock issue (internal id 10, number 3, project demo/proj). */
function makeMock(initialState: string, opts: { rejectTransition?: boolean } = {}) {
	let state = initialState;
	let transitionPosts = 0;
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
			reply(200, [{ id: 10, projectId: 7, title: "mock issue", state, number: 3 }]);
			return;
		}
		if (url.pathname === "/~api/issues/10/state-transitions" && req.method === "POST") {
			let body = "";
			req.on("data", (c: Buffer) => {
				body += c.toString();
			});
			req.on("end", () => {
				transitionPosts += 1;
				if (opts.rejectTransition) {
					// OneDev IssueResource.transitState: no manual spec for this state name -> 406.
					reply(406, {
						error:
							"No applicable manual transition spec found for current user (issue: demo/proj#3, from state: Open, to state: Closed)",
					});
					return;
				}
				const parsed = JSON.parse(body || "{}") as { state?: string };
				if (parsed.state) state = parsed.state;
				raw(200, "");
			});
			return;
		}
		reply(404, {});
	});
	return {
		server,
		postCount: () => transitionPosts,
		currentState: () => state,
	};
}

async function withMock<T>(
	fn: (cli: Client, m: ReturnType<typeof makeMock>) => Promise<T>,
	initialState: string,
	opts: { rejectTransition?: boolean } = {}
): Promise<T> {
	const m = makeMock(initialState, opts);
	await new Promise<void>((resolve) => m.server.listen(0, "127.0.0.1", resolve));
	try {
		const address = m.server.address();
		if (address === null || typeof address === "string") throw new Error("mock not ready");
		const cli = (await startBusinessClient({
			server: `http://127.0.0.1:${address.port}`,
		})) as unknown as Client;
		return await fn(cli, m);
	} finally {
		await stopServer(m.server);
	}
}

describe("#6 close/reopen idempotent no-op", () => {
	it("close×2: first migrates Open->Closed (1 POST), second is a no-op (still 1 POST)", async () => {
		await withMock(async (cli, m) => {
			// vNext D.2: close takes refs:string[] and answers the foolproof aggregate.
			const firstBatch = await issuesOps.closeIssue(cli, ["demo/proj#3"]);
			expect(firstBatch.total).toBe(1);
			expect(firstBatch.succeeded).toBe(1);
			expect(firstBatch.failed).toBe(0);
			const first = firstBatch.results[0] as TransitionResult;
			expect(first.noop).toBeUndefined();
			expect(first.toState).toBe("Closed");
			expect(first.fromState).toBe("Open");
			expect(m.currentState()).toBe("Closed");
			expect(m.postCount()).toBe(1);

			const secondBatch = await issuesOps.closeIssue(cli, ["demo/proj#3"]);
			expect(secondBatch.succeeded).toBe(1); // idempotent noop counts as succeeded
			const second = secondBatch.results[0] as TransitionResult;
			expect(second.noop).toBe(true);
			expect(second.ref).toBe("demo/proj#3");
			expect(second.state).toBe("Closed");
			expect(second.title).toBe("mock issue");
			expect(second.urlHint).toBe("demo/proj#3");
			expect(typeof second.oneLiner).toBe("string");
			expect(second.oneLiner).not.toContain("->"); // nothing transitioned
			expect(m.postCount()).toBe(1); // NO extra POST
		}, "Open");
	});

	it("reopen×2: first migrates Closed->Open (1 POST), second is a no-op", async () => {
		await withMock(async (cli, m) => {
			const first = (await issuesOps.reopenIssue(
				cli,
				"#3",
				"done again",
				"demo/proj"
			)) as TransitionResult;
			expect(first.noop).toBeUndefined();
			expect(first.toState).toBe("Open");
			expect(m.postCount()).toBe(1);

			const second = (await issuesOps.reopenIssue(
				cli,
				"#3",
				undefined,
				"demo/proj"
			)) as TransitionResult;
			expect(second.noop).toBe(true);
			expect(second.state).toBe("Open");
			expect(m.postCount()).toBe(1);
		}, "Closed");
	});

	it("close on an OPEN issue still performs the real migration (comment delivered)", async () => {
		await withMock(async (cli, m) => {
			// vNext C: the target state rides opts.closedStates[0]; the comment rides
			// opts.comment and is delivered on real transitions only.
			const r = (await issuesOps.closeIssue(cli, ["demo/proj#3"], { comment: "done for now" }))
				.results[0] as TransitionResult;
			expect(r.noop).toBeUndefined();
			expect(r.toState).toBe("Closed");
			expect(r.oneLiner).toContain("Open->Closed");
			expect(m.postCount()).toBe(1);
			expect(m.currentState()).toBe("Closed");
		}, "Open");
	});

	it("reopen on an already-OPEN issue is a pure no-op (no POST)", async () => {
		await withMock(async (cli, m) => {
			const r = (await issuesOps.reopenIssue(cli, "demo/proj#3")) as TransitionResult;
			expect(r.noop).toBe(true);
			expect(r.number).toBe(3);
			expect(m.postCount()).toBe(0); // never even touched the endpoint
		}, "Open");
	});

	// R3 补验 B: stock state names are hardcoded (no non-admin endpoint lists a
	// project's states), so a custom-state instance must fail with a hint that
	// says exactly that — flat, translated, batch-safe.
	it("close against a custom-state instance (406): STATE_TRANSITION failure item carries the hint", async () => {
		await withMock(
			async (cli) => {
				// vNext D.2: a per-ref failure neither throws nor aborts — it lands in
				// results[] as {ref, code, message}. Assert the STABLE code plus the
				// D.5 candidate-name hint instead of parsing prose alone.
				const batch = await issuesOps.closeIssue(cli, ["demo/proj#3"]);
				expect(batch.total).toBe(1);
				expect(batch.succeeded).toBe(0);
				expect(batch.failed).toBe(1);
				const f = batch.results[0] as Record<string, unknown>;
				expect(f.ref).toBe("demo/proj#3");
				expect(f.code).toBe("STATE_TRANSITION");
				const msg = String(f.message);
				expect(msg).toContain("实例可能自定义状态名");
				expect(msg).toContain("No applicable manual transition spec");
				expect(msg).toContain("候选状态名"); // D.5: candidate state names listed
				// translated=true -> batch paths must pass it through verbatim (flat error)
				expect(msg.split("原始错误").length - 1).toBeLessThanOrEqual(1);
			},
			"Open",
			{ rejectTransition: true }
		);
	});
});
