/**
 * Unit tests for project scoping of /issues via the OneDev query language.
 *
 * /~api/issues takes NO project parameter — scoping rides on the query:
 * `"Project" is "<full project path>"`. Source-verified semantics
 * (ProjectCriteria.java -> WildcardUtils.matchPath): the value must be the
 * FULL PATH (a bare name matches nothing) and wildcards are supported.
 * Wire gotcha: slashes must be %2F-encoded in the URL or the criterion
 * silently matches nothing (our client serializes with URLSearchParams,
 * which always emits %2F).
 * A local mock HTTP server emulates this and asserts:
 *   - every scoped request carries the "Project" criterion
 *   - the raw wire URL percent-encodes "/" as %2F inside the query value
 *   - path matching is full-path based (name does NOT match)
 *   - state filter and-combines; offset/limit page server-side
 *   - onedev_ready checks scoped open issues only
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { startBusinessClient, stopServer } from "./support/business-runtime-fixture.js";

const { DirectOneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const { listIssues } = await import(new URL("../dist/issues.js", import.meta.url).pathname);
const { readyIssues } = await import(new URL("../dist/ready.js", import.meta.url).pathname);
const { evaluateIssueQuery, QueryError } = await import("./support/issue-query-eval.js");

interface MockState {
	queries: string[];
	rawUrls: string[];
	nameStyleQueries: number;
}

const PATH_R2 = "trial-import-issue2-r2/carcoonzyk/pi-inject";
const PROJECTS: { id: number; path: string }[] = [
	{ id: 9, path: PATH_R2 },
	{ id: 1, path: "pi-onedev-smoke" },
];

// Mixed fixture: 3 open + 1 closed in r2; 2 open + 1 closed in smoke.
const ISSUES = [
	{ id: 101, number: 1, title: "r2 one", state: "Open", projectId: 9 },
	{
		id: 102,
		number: 2,
		title: "r2 two (assigned)",
		state: "Open",
		projectId: 9,
		assignees: ["bob"],
	},
	{ id: 103, number: 3, title: "r2 three", state: "Open", projectId: 9 },
	{ id: 104, number: 4, title: "r2 closed", state: "Closed", projectId: 9 },
	{ id: 201, number: 1, title: "smoke open A", state: "Open", projectId: 1 },
	{ id: 202, number: 2, title: "smoke open B", state: "Open", projectId: 1 },
	{ id: 203, number: 3, title: "smoke closed", state: "Closed", projectId: 1 },
];

/**
 * 名字式（非完整路径）Project 作用域的计数——只做记账，判据本身在
 * `test/support/issue-query-eval.ts` 的 ProjectCriteria.matchPath 等价物里。
 */
function countNameStyleProjectScopes(query: string): number {
	let n = 0;
	for (const m of query.matchAll(/"Project"\s+is\s+"((?:[^"\\]|\\.)*)"/g)) {
		if (!m[1].includes("/")) n += 1;
	}
	return n;
}

function makeMock(state: MockState): Promise<{ server: http.Server }> {
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		state.rawUrls.push(req.url ?? "");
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
			const q = url.searchParams.get("query") ?? "";
			state.queries.push(q);

			// 真语法求值（pi-onedev#96）：query 写坏即 406，绝不静默零行。
			const evalIssues = ISSUES.map((i) => ({
				id: i.id,
				number: i.number,
				title: i.title,
				state: i.state,
				projectPath: PROJECTS.find((p) => p.id === i.projectId)?.path ?? "",
				assignees: (i as { assignees?: string[] }).assignees ?? [],
			}));
			let rows: typeof evalIssues;
			try {
				rows = evaluateIssueQuery(q, { issues: evalIssues, links: [] });
			} catch (err) {
				if (err instanceof QueryError) {
					reply(err.status, { error: err.message });
					return;
				}
				throw err;
			}
			state.nameStyleQueries += countNameStyleProjectScopes(q);
			const offset = Number(url.searchParams.get("offset")) || 0;
			const count = Number(url.searchParams.get("count")) || 100;
			reply(200, rows.slice(offset, offset + count));
			return;
		}
		const m = /^\/~api\/issues\/(\d+)\/fields$/.exec(url.pathname);
		if (m && req.method === "GET") {
			const id = Number(m[1]);
			reply(200, { Assignees: id === 102 ? ["bob"] : [] });
			return;
		}
		reply(404, {});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server })));
}

async function withMock<T>(
	fn: (cli: InstanceType<typeof DirectOneDevClient>, state: MockState) => Promise<T>
): Promise<T> {
	const state: MockState = {
		queries: [],
		rawUrls: [],
		nameStyleQueries: 0,
	};
	const { server } = await makeMock(state);
	try {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("mock server not ready");
		const cli = await startBusinessClient({ server: `http://127.0.0.1:${address.port}` });
		return await fn(cli, state);
	} finally {
		await stopServer(server);
	}
}

describe("listIssues scoping via Project criterion", () => {
	it("scopes by full-path Project criterion, %2F-encoded on the wire", async () => {
		await withMock(async (cli, state) => {
			const rows = await listIssues(cli, { project: PATH_R2, limit: 50 });
			expect(rows.map((i) => i.id)).toEqual([101, 102, 103, 104]);
			expect(state.queries.length).toBe(1);
			expect(state.queries[0]).toMatch(
				/"Project" is "trial-import-issue2-r2\/carcoonzyk\/pi-inject"/
			);
			// the slash inside the path value must be %2F in the raw request target
			expect(state.rawUrls.every((u) => !/query=[^&]*pi-inject/.test(u) || u.includes("%2F"))).toBe(
				true
			);
		});
	});

	it("project NAME alone never matches (OneDev full-path semantics)", async () => {
		await withMock(async (cli, state) => {
			const rows = await listIssues(cli, { project: "pi-inject", limit: 50 });
			expect(rows.length, "bare name must return empty, like live OneDev").toBe(0);
			expect(state.nameStyleQueries).toBe(1);
		});
	});

	it("combines state filter with project scope", async () => {
		await withMock(async (cli) => {
			const open = await listIssues(cli, { project: PATH_R2, state: "Open", limit: 50 });
			expect(open.map((i) => i.id)).toEqual([101, 102, 103]);
		});
	});

	it("offset/limit page the scoped result server-side", async () => {
		await withMock(async (cli, state) => {
			const page2 = await listIssues(cli, { project: PATH_R2, offset: 2, limit: 2 });
			expect(page2.map((i) => i.id)).toEqual([103, 104]);
			const lastUrl = state.rawUrls.at(-1) ?? "";
			expect(lastUrl).toMatch(/offset=2/);
		});
	});
});

describe("readyIssues / resolveIssue", () => {
	it("readyIssues checks only scoped non-terminal issues and skips assigned ones", async () => {
		await withMock(async (cli, state) => {
			// pi-onedev#72：阻塞轴恒开且已下推（本用例只验证作用域/状态链）。
			const r = await readyIssues(cli, { project: PATH_R2 });
			// vNext E contract: readiness rides a per-terminal-state "State" is not
			// chain over closedStates — NOT a hardcoded "State" is "Open".
			expect(state.queries.length).toBe(1);
			expect(state.queries[0]).toContain(`"Project" is "${PATH_R2}"`);
			expect(state.queries[0]).toContain('"State" is not "Closed"');
			expect(state.queries[0]).not.toContain('"State" is "Open"');
			expect(r.checked).toBe(2); // #96：已指派票在**服务端**被过滤，不在候选行里
			expect(r.issues.map((i) => i.number)).toEqual([1, 3]);
		});
	});

	it("resolveIssue resolves projectPath#number through the Project criterion", async () => {
		const { resolveIssue } = await import(new URL("../dist/issues.js", import.meta.url).pathname);
		await withMock(async (cli) => {
			const wire = await resolveIssue(cli, `${PATH_R2}#2`);
			expect(wire.id).toBe(102);
		});
	});
});
