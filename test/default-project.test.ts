/**
 * Issue #11 — defaultProject must reach the ops layer from ALL tool surfaces.
 *
 * Before: onedev_comments / onedev_links / onedev_assignees had NO project
 * parameter in their registered schemas, so bare refs ("#12"/"12") always
 * failed even though every op already accepted defaultProject. This test:
 *   1. asserts the REGISTRATION SURFACE exposes `project` on all three tools;
 *   2. drives one bare-ref + project path per module against an HTTP mock
 *      (comments add/list, links list, assignees get/set/clear/claim).
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { startBusinessClient, stopServer } from "./support/business-runtime-fixture.js";

const { DirectOneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const { default: register } = await import(new URL("../dist/index.js", import.meta.url).pathname);
const { addComment, listComments } = await import(
	new URL("../dist/comments.js", import.meta.url).pathname
);
const { listLinks } = await import(new URL("../dist/links.js", import.meta.url).pathname);
const { claimIssue, clearAssignees, getAssignees, setAssignees } = await import(
	new URL("../dist/assignees.js", import.meta.url).pathname
);

// ---------------------------------------------------------------------------
// 1) registration surface: project param present on all three tools (#11)
// ---------------------------------------------------------------------------
interface ToolDef {
	name: string;
	parameters?: { properties?: Record<string, unknown> };
	execute?: (...args: unknown[]) => unknown;
}

const defs: ToolDef[] = [];
register({
	on() {},
	registerTool(def: ToolDef) {
		defs.push(def);
	},
	registerCommand() {},
	async notify() {},
} as never);

for (const name of ["onedev_comment", "onedev_plan", "onedev_attach"]) {
	it(`${name} registers a project param for bare refs`, () => {
		const def = defs.find((d) => d.name === name);
		expect(def).toBeDefined();
		const props = def?.parameters?.properties ?? {};
		expect(props.project).toBeDefined();
		expect(JSON.stringify(props.project)).toContain("REQUIRED");
	});
}

// ---------------------------------------------------------------------------
// 2) ops-level: bare ref + defaultProject reaches resolution over HTTP mock
// ---------------------------------------------------------------------------
const ISSUE = { id: 42, number: 12, projectId: 1, title: "twelve", state: "Open" };

function makeMock() {
	return new Promise<{ server: http.Server }>((resolve) => {
		const comments: unknown[] = [];
		const fields: unknown[] = [];
		let assignees: string[] | null = null;
		const server = http.createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://mock");
			const reply = (code: number, body: unknown) => {
				res.writeHead(code, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
			};
			const readBody = (fn: (b: string) => void) => {
				let body = "";
				req.on("data", (c) => {
					body += c;
				});
				req.on("end", () => fn(body));
			};
			if (!req.headers.authorization) {
				reply(401, { error: "unauthorized" });
				return;
			}
			if (url.pathname === "/~api/users/me") return reply(200, { id: 9, name: "alice" });
			if (url.pathname === "/~api/projects/1")
				return reply(200, { id: 1, path: "proj-a", name: "proj-a" });
			if (url.pathname === "/~api/issues" && req.method === "GET") {
				// query language filter: Project + Number (mock-level parse)
				const q = url.searchParams.get("query") ?? "";
				const projOk = q.includes('"Project" is "proj-a"');
				const numMatch = /"Number"\s+is\s+"(\d+)"/.exec(q);
				const numOk = numMatch ? Number(numMatch[1]) === ISSUE.number : false;
				return reply(200, projOk && numOk ? [ISSUE] : []);
			}
			if (url.pathname === "/~api/issues/42") return reply(200, ISSUE);
			if (url.pathname === "/~api/issue-comments" && req.method === "POST") {
				readBody((b) => {
					comments.push(JSON.parse(b));
					reply(200, 88);
				});
				return;
			}
			if (url.pathname === "/~api/issues/42/comments") {
				return reply(200, [{ id: 7, content: "hi" }]);
			}
			if (url.pathname === "/~api/issues/42/fields") {
				if (req.method === "GET") return reply(200, { Assignees: assignees });
				readBody((b) => {
					fields.push(JSON.parse(b));
					assignees = (JSON.parse(b) as { Assignees: string[] | null }).Assignees;
					reply(200, {});
				});
				return;
			}
			if (url.pathname === "/~api/issues/42/changes") return reply(200, []);
			if (url.pathname === "/~api/issues/42/links") return reply(200, []);
			reply(404, {});
		});
		server.listen(0, "127.0.0.1", () => resolve({ server }));
	});
}

async function withMock<T>(
	fn: (cli: InstanceType<typeof DirectOneDevClient>) => Promise<T>
): Promise<T> {
	const { server } = await makeMock();
	try {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("mock not ready");
		const cli = await startBusinessClient({ server: `http://127.0.0.1:${address.port}` });
		return await fn(cli);
	} finally {
		await stopServer(server);
	}
}

describe("bare ref + defaultProject per module (#11)", () => {
	it("comments: add + list with bare '#12' and project scope", async () => {
		await withMock(async (cli) => {
			const added = await addComment(cli, {
				ref: "#12",
				content: "hello",
				defaultProject: "proj-a",
			});
			expect(added.issue).toBe(12);
			const listed = await listComments(cli, { ref: "12", defaultProject: "proj-a" });
			// pi-onedev#83: list 返回窗口化对象（不是裸数组）
			expect(listed.totalCount).toBeGreaterThan(0);
			expect(listed.comments.length).toBeGreaterThan(0);
		});
	});

	it("links: list with bare '#12' and project scope", async () => {
		await withMock(async (cli) => {
			const links = await listLinks(cli, { ref: "#12", defaultProject: "proj-a" });
			expect(Array.isArray(links)).toBe(true);
		});
	});

	it("assignees: get / set / clear / claim with bare '12' and project scope", async () => {
		await withMock(async (cli) => {
			expect(await getAssignees(cli, "12", "proj-a")).toEqual([]);
			const s = await setAssignees(cli, { ref: "#12", users: ["bob"], defaultProject: "proj-a" });
			expect(s.issue).toBe(12);
			const c = await clearAssignees(cli, { ref: "#12", defaultProject: "proj-a" });
			expect(c.assignees).toEqual([]);
			const claim = await claimIssue(cli, { ref: "#12", user: "carol", defaultProject: "proj-a" });
			expect(claim.claimed).toBe(true);
			expect(claim.user).toBe("carol");
		});
	});
});
