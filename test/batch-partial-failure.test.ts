/**
 * R3 #9 — batch promises must degrade gracefully per-item: every batch surface
 * (issues create/update, comments add, links add) needs at least one PARTIAL
 * FAILURE path asserting the {total, succeeded, failed, results} aggregate is
 * exact and results[].error stays FLAT (OneDevError.translated errors are
 * passed through verbatim by batchItemError(); raw Errors are translated once,
 * so guidance text must never nest "原始错误" inside itself).
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { startBusinessClient, stopServer } from "./support/business-runtime-fixture.js";

type Client = InstanceType<typeof import("../dist/client.js")["DirectOneDevClient"]>;

const { DirectOneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const issuesOps = await import(new URL("../dist/issues.js", import.meta.url).pathname);
const commentsOps = await import(new URL("../dist/comments.js", import.meta.url).pathname);
const linksOps = await import(new URL("../dist/links.js", import.meta.url).pathname);

/** Wire issues served by the mock: demo/proj has #1 (id 10) and #2 (id 11). */
const ISSUES: Record<number, unknown> = {
	1: { id: 10, number: 1, title: "one", state: "Open", projectId: 7 },
	2: { id: 11, number: 2, title: "two", state: "Open", projectId: 7 },
};

interface Req {
	method?: string;
	pathname: string;
	query: URLSearchParams;
	bodyText: string;
}

/**
 * Mock OneDev. Behavior knobs per test:
 * - createFailOnTitle: POST /issues replies 500 when the body title includes this fragment.
 * Resolution failures come free: any "Number" not in ISSUES resolves to [] -> foolproof 工单未找到.
 */
async function makeMock(opts: { createFailOnTitle?: string } = {}) {
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const url = new URL(req.url ?? "/", "http://mock");
			const r: Req = {
				method: req.method,
				pathname: url.pathname,
				query: url.searchParams,
				bodyText: Buffer.concat(chunks).toString("utf8"),
			};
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
			if (r.pathname === "/~api/users/me") {
				reply(200, { id: 1, name: "alice" });
				return;
			}
			if (r.pathname === "/~api/projects/7") {
				reply(200, { id: 7, path: "demo/proj", name: "proj" });
				return;
			}
			if (r.pathname === "/~api/issues" && r.method === "GET") {
				const m = r.query.get("query")?.match(/"Number" is "(\d+)"/);
				const num = m ? Number(m[1]) : Number.NaN;
				reply(200, ISSUES[num] ? [ISSUES[num]] : []);
				return;
			}
			if (r.pathname === "/~api/issues" && r.method === "POST") {
				if (opts.createFailOnTitle && r.bodyText.includes(opts.createFailOnTitle)) {
					reply(500, { error: "kaboom" });
					return;
				}
				raw(200, "55"); // OneDev returns the bare new internal id
				return;
			}
			if (/^\/~api\/issues\/\d+\/title$/.test(r.pathname)) {
				raw(200, "");
				return;
			}
			if (r.pathname === "/~api/issue-comments") {
				raw(200, "77");
				return;
			}
			if (r.pathname === "/~api/issue-links") {
				raw(200, "88");
				return;
			}
			reply(404, { error: `unmocked ${String(r.method)} ${r.pathname}` });
		});
	});
	const port = await new Promise<number>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") throw new Error("mock not ready");
			resolve(address.port);
		});
	});
	const cli = await startBusinessClient({ server: `http://127.0.0.1:${port}` });
	return { server, cli };
}

/** Flat-error guard: translated guidance must never nest itself ("原始错误" at most once). */
function assertFlatError(err: string | undefined): void {
	expect(err, "failed item must carry an error").toBeTruthy();
	expect((err ?? "").split("原始错误").length - 1).toBeLessThanOrEqual(1);
}

describe("#9 batch partial failure aggregates", () => {
	it("createIssuesBatch: 1 ok + 1 fail -> total/succeeded/failed exact, error flat", async () => {
		const { server, cli } = await makeMock({ createFailOnTitle: "boom" });
		try {
			const resolveProject = async () => ({ id: 7, path: "demo/proj" });
			const batch = await issuesOps.createIssuesBatch(
				cli,
				"demo/proj",
				[{ title: "fine issue" }, { title: "boom issue" }],
				resolveProject
			);
			expect(batch.total).toBe(2);
			expect(batch.succeeded).toBe(1);
			expect(batch.failed).toBe(1);
			expect(batch.results[0].ok).toBe(true);
			expect(batch.results[0].id).toBe(55);
			expect(batch.results[1].ok).toBe(false);
			assertFlatError(batch.results[1].error);
		} finally {
			await stopServer(server);
		}
	});

	it("updateIssuesBatch: missing ref fails flat while the good ref updates", async () => {
		const { server, cli } = await makeMock();
		try {
			const batch = await issuesOps.updateIssuesBatch(cli, [
				{ ref: "demo/proj#1", title: "renamed" },
				{ ref: "demo/proj#99", title: "ghost" },
			]);
			expect(batch.total).toBe(2);
			expect(batch.succeeded).toBe(1);
			expect(batch.failed).toBe(1);
			expect(batch.results[0].ok).toBe(true);
			expect(batch.results[0].updated).toEqual(["title"]);
			expect(batch.results[1].ok).toBe(false);
			assertFlatError(batch.results[1].error);
			// resolution miss produces the foolproof 工单未找到 guidance exactly once
			expect(batch.results[1].error).toContain("工单未找到");
		} finally {
			await stopServer(server);
		}
	});

	it("addCommentsBatch: partial failure keeps {total,succeeded,failed} honest", async () => {
		const { server, cli } = await makeMock();
		try {
			const batch = await commentsOps.addCommentsBatch(cli, [
				{ ref: "demo/proj#1", content: "hello" },
				{ ref: "demo/proj#99", content: "into the void" },
			]);
			expect(batch.total).toBe(2);
			expect(batch.succeeded).toBe(1);
			expect(batch.failed).toBe(1);
			expect(batch.results[0].ok).toBe(true);
			expect(batch.results[0].id).toBe(77);
			expect(batch.results[1].ok).toBe(false);
			assertFlatError(batch.results[1].error);
		} finally {
			await stopServer(server);
		}
	});

	it("addLinksBatch: second link fails on unresolvable target, first succeeds", async () => {
		const { server, cli } = await makeMock();
		try {
			const batch = await linksOps.addLinksBatch(cli, [
				{ source: "demo/proj#1", target: "demo/proj#2" },
				{ source: "demo/proj#1", target: "demo/proj#99" },
			]);
			expect(batch.total).toBe(2);
			expect(batch.succeeded).toBe(1);
			expect(batch.failed).toBe(1);
			expect(batch.results[0].ok).toBe(true);
			expect(batch.results[0].id).toBe(88);
			expect(batch.results[1].ok).toBe(false);
			assertFlatError(batch.results[1].error);
		} finally {
			await stopServer(server);
		}
	});
});
