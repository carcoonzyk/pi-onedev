/**
 * vNext D contracts over a local HTTP mock (runs against built dist/):
 *
 * - transitionIssue: client-side idempotent noop (target already current ->
 *   {noop:true}, ZERO state-transition POSTs, case-insensitive match); custom
 *   state 406 -> thrown OneDevError carries code STATE_TRANSITION plus a hint
 *   listing the candidate state names (stock four + caller extras).
 * - closeIssue: batch aggregate {total,succeeded,failed,results} — a per-ref
 *   failure NEVER aborts the remaining refs; failure elements are
 *   {ref, code, message}; idempotent noops count as succeeded.
 * - updateIssue descriptionMode: "append" GETs the stored description first
 *   and posts `<current>\n\n<new>`; "replace" (default) posts verbatim with
 *   NO read-back.
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { startBusinessClient, stopServer } from "./support/business-runtime-fixture.js";

type Client = InstanceType<typeof import("../dist/client.js")["DirectOneDevClient"]>;

const { DirectOneDevClient, OneDevError } = await import(
	new URL("../dist/client.js", import.meta.url).pathname
);
const ops = await import(new URL("../dist/issues.js", import.meta.url).pathname);

interface MockHandle {
	server: http.Server;
	transitionPosts: () => number;
	descriptionPosts: () => string[];
	detailGets: () => number;
	setDescription: (d: string) => void;
}

function makeMock(opts: { rejectTransition?: boolean } = {}): MockHandle {
	/** number -> state (project demo/proj, ids 10/11; number 99 always 500s). */
	const states = new Map<number, string>([
		[3, "Open"],
		[4, "Open"],
	]);
	let stored = "旧描述";
	let transitions = 0;
	let details = 0;
	const descriptions: string[] = [];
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
		if (url.pathname === "/~api/projects/7") {
			reply(200, { id: 7, path: "demo/proj", name: "proj" });
			return;
		}
		if (url.pathname === "/~api/issues" && req.method === "GET") {
			const q = url.searchParams.get("query") ?? "";
			const m = /"Number" is "(\d+)"/.exec(q);
			const n = m ? Number(m[1]) : Number.NaN;
			if (n === 99) {
				// deterministic non-404 failure so the batch item maps to UPSTREAM
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "boom" }));
				return;
			}
			const id = n === 4 ? 11 : 10;
			const state = states.get(n) ?? "Open";
			reply(200, [{ id, projectId: 7, title: `mock issue ${n}`, state, number: n }]);
			return;
		}
		const fields = /^\/~api\/issues\/(\d+)\/fields$/.exec(url.pathname);
		if (fields && req.method === "GET") {
			reply(200, { Assignees: [] });
			return;
		}
		const detail = /^\/~api\/issues\/(\d+)$/.exec(url.pathname);
		if (detail && req.method === "GET") {
			details += 1;
			reply(200, { id: Number(detail[1]), description: stored });
			return;
		}
		if (url.pathname.endsWith("/state-transitions") && req.method === "POST") {
			let body = "";
			req.on("data", (c: Buffer) => {
				body += c.toString();
			});
			req.on("end", () => {
				transitions += 1;
				if (opts.rejectTransition) {
					// OneDev IssueResource.transitState: unknown manual spec -> 406.
					res.writeHead(406, { "content-type": "text/plain" });
					res.end(
						"No applicable manual transition spec found for current user (issue: demo/proj#3, from state: Open, to state: Doing)"
					);
					return;
				}
				const parsed = JSON.parse(body || "{}") as { state?: string };
				// fixture ids: 10 -> number 3, 11 -> number 4
				if (parsed.state) {
					states.set(url.pathname.startsWith("/~api/issues/11/") ? 4 : 3, parsed.state);
				}
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("");
			});
			return;
		}
		const desc = /^\/~api\/issues\/(\d+)\/description$/.exec(url.pathname);
		if (desc && req.method === "POST") {
			let body = "";
			req.on("data", (c: Buffer) => {
				body += c.toString();
			});
			req.on("end", () => {
				descriptions.push(body);
				stored = body;
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("");
			});
			return;
		}
		reply(404, {});
	});
	return {
		server,
		transitionPosts: () => transitions,
		descriptionPosts: () => descriptions,
		detailGets: () => details,
		setDescription: (d: string) => {
			stored = d;
		},
	};
}

async function withMock<T>(
	fn: (cli: Client, m: MockHandle) => Promise<T>,
	opts: { rejectTransition?: boolean } = {}
): Promise<T> {
	const m = makeMock(opts);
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

describe("transitionIssue vNext contract", () => {
	it("already-current target -> noop:true with ZERO state-transition POSTs (case-insensitive)", async () => {
		await withMock(async (cli, m) => {
			const r = await ops.transitionIssue(cli, "demo/proj#3", "Open");
			expect(r.noop).toBe(true);
			expect(r.fromState).toBe("Open");
			expect(r.toState).toBe("Open");
			expect(r.ref).toBe("demo/proj#3");
			expect(typeof r.urlHint).toBe("string");
			expect(m.transitionPosts()).toBe(0);

			// sameState is trimmed+lowercased: "open" must still be detected as noop
			const lower = await ops.transitionIssue(cli, "demo/proj#3", "open");
			expect(lower.noop).toBe(true);
			expect(m.transitionPosts()).toBe(0);
		});
	});

	it("custom-state 406 throws OneDevError coded STATE_TRANSITION with candidate-name hint", async () => {
		await withMock(
			async (cli) => {
				let caught: unknown;
				try {
					// pi-onedev#156 约束 5：候选集由**调用方**给（工具层传 `stateCandidatesFrom(cfg)`），
					// transitionIssue 逐字采用——不再掺 stock 四态（那四态与本实例完全对不上）。
					const candidates = ["Doing", "In Progress", "In Review", "Closed", "Open"];
					await ops.transitionIssue(cli, "demo/proj#3", "Nope", "why", undefined, candidates);
				} catch (err) {
					caught = err;
				}
				expect(caught).toBeInstanceOf(OneDevError);
				const e = caught as InstanceType<typeof OneDevError>;
				expect(e.code).toBe("STATE_TRANSITION"); // stable envelope code
				expect(e.hint).toContain("目标态「Nope」被服务端拒绝");
				// 精确相等（非 contains）：列表与传入候选集完全一致，顺序也跟传入顺序。
				expect(e.hint?.endsWith("候选状态名：Doing、In Progress、In Review、Closed、Open")).toBe(
					true
				);
				// 负控：stock 名单不得被实现层私自拼回去。
				for (const stock of ["Released", "Discarded"]) {
					expect(e.hint).not.toContain(stock);
				}
				expect(e.message).toContain("No applicable manual transition spec");
			},
			{ rejectTransition: true }
		);
	});
});

describe("closeIssue batch aggregate (vNext D.2)", () => {
	it("partial failure never aborts: {ref,code,message} item + briefs in ref order, noop counts as succeeded", async () => {
		await withMock(async (cli, m) => {
			const batch = await ops.closeIssue(cli, ["demo/proj#3", "demo/proj#99", "demo/proj#4"], {
				comment: "批量关票",
			});
			expect(batch.total).toBe(3);
			expect(batch.succeeded).toBe(2);
			expect(batch.failed).toBe(1);

			const [ok1, bad, ok2] = batch.results;
			expect(ok1.number).toBe(3);
			expect(ok1.toState).toBe("Closed");

			// deterministic UPSTREAM: resolution of #99 hit an HTTP 500
			expect(bad.ref).toBe("demo/proj#99");
			expect(bad.code).toBe("UPSTREAM");
			expect(typeof bad.message).toBe("string");
			expect((bad.message as string).length).toBeGreaterThan(0);

			// the ref AFTER the failed one was still processed (no abort)
			expect(ok2.number).toBe(4);
			expect(ok2.toState).toBe("Closed");
			expect(m.transitionPosts()).toBe(2); // exactly the two real migrations

			// closing again: both are idempotent noops that count as succeeded
			const again = await ops.closeIssue(cli, ["demo/proj#3", "demo/proj#4"]);
			expect(again.failed).toBe(0);
			expect(again.succeeded).toBe(2);
			expect((again.results[0] as { noop?: boolean }).noop).toBe(true);
			expect((again.results[1] as { noop?: boolean }).noop).toBe(true);
			expect(m.transitionPosts()).toBe(2); // still zero extra POSTs
		});
	});
});

describe("updateIssue descriptionMode (vNext D.4)", () => {
	it("append reads the stored description first and posts <current>\\n\\n<new>", async () => {
		await withMock(async (cli, m) => {
			const r = await ops.updateIssue(cli, "demo/proj#3", {
				description: "追加段落",
				descriptionMode: "append",
			});
			expect(m.detailGets()).toBe(1); // read-modify-write really read
			expect(m.descriptionPosts()).toEqual(["旧描述\n\n追加段落"]);
			expect(r.updated).toEqual(["description"]);
			expect(r.ok).toBe(true);
		});
	});

	it("empty stored description appends WITHOUT a leading separator", async () => {
		await withMock(async (cli, m) => {
			m.setDescription("");
			await ops.updateIssue(cli, "demo/proj#3", {
				description: "首段内容",
				descriptionMode: "append",
			});
			expect(m.descriptionPosts()).toEqual(["首段内容"]);
		});
	});

	it("replace (default) posts verbatim and performs NO read-back", async () => {
		await withMock(async (cli, m) => {
			const r = await ops.updateIssue(cli, "demo/proj#3", { description: "全新描述" });
			expect(m.detailGets()).toBe(0);
			expect(m.descriptionPosts()).toEqual(["全新描述"]);
			expect(r.updated).toEqual(["description"]);
		});
	});
});
