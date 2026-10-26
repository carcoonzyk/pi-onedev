/**
 * Issue #18 — listIssues pagination foolproofing.
 *
 * OneDev server facts (server-core IssueResource.java queryIssues ~L268-289
 * + RestConstants.java):
 *   - `if (!SecurityUtils.isAdministrator(subject) && count >
 *     RestConstants.MAX_PAGE_SIZE) throw new NotAcceptableException(...)`
 *     with MAX_PAGE_SIZE = 100 → a non-admin account gets a hard 4xx for
 *     count > 100.
 * The client therefore clamps limit to 100 and reports it (傻瓜化：告知而非
 * 静默). The offset path is a SINGLE-PAGE window by design (no continuation);
 * that contract is documented in docs/agents/onedev.md.
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";

const { default: register } = await import(new URL("../dist/index.js", import.meta.url).pathname);
const { clampPageLimit, listIssuesDetailed } = await import(
	new URL("../dist/issues.js", import.meta.url).pathname
);

interface GetCall {
	path: string;
	query: Record<string, unknown>;
}

function makeCli(page: number): {
	cli: never;
	gets: GetCall[];
	pagedLimits: (number | undefined)[];
} {
	const gets: GetCall[] = [];
	const pagedLimits: (number | undefined)[] = [];
	const cli = {
		async get(path: string, query: Record<string, unknown>) {
			gets.push({ path, query });
			// single page of `page` rows regardless of requested count
			return Array.from({ length: page }, (_v, i) => ({ id: i, number: i, title: "t" }));
		},
		async getPaged(_path: string, _query: unknown, limit?: number) {
			pagedLimits.push(limit);
			const max = typeof limit === "number" ? limit : page;
			return Array.from({ length: Math.min(max, page) }, (_v, i) => ({
				id: i,
				number: i,
				title: "t",
			}));
		},
		// #112：listIssuesDetailed 的分批路径走 getPagedResult（完整性三件套的唯一来源）。
		async getPagedResult(path: string, query: unknown, limit?: number) {
			const items = await this.getPaged(path, query, limit);
			const exhausted = items.length < (typeof limit === "number" ? limit : page);
			return {
				items,
				exhausted,
				completeness: { returned: items.length, truncated: !exhausted, nextOffset: null },
			};
		},
	};
	return { cli: cli as never, gets, pagedLimits };
}

describe("clampPageLimit (#18)", () => {
	it("clamps >100 to the OneDev MAX_PAGE_SIZE and flags it", () => {
		expect(clampPageLimit(250)).toEqual({ limit: 100, clamped: true });
		expect(clampPageLimit(100)).toEqual({ limit: 100, clamped: false });
		expect(clampPageLimit(50)).toEqual({ limit: 50, clamped: false });
		expect(clampPageLimit(undefined)).toEqual({ limit: 100, clamped: false });
	});
});

describe("listIssuesDetailed clamping + pagination (#18 / #39)", () => {
	it("paged path: limit 250 is passed through to getPaged without clamping (#39)", async () => {
		const { cli, pagedLimits } = makeCli(300);
		const r = await listIssuesDetailed(cli, { project: "p", limit: 250 });
		expect(pagedLimits).toEqual([250]);
		expect(r.issues).toHaveLength(250);
		expect(r.hint).toBeUndefined();
	});

	it("offset path: single-page window, count is clamped too", async () => {
		const { cli, gets } = makeCli(5);
		const r = await listIssuesDetailed(cli, { offset: 200, limit: 500 });
		expect(gets).toHaveLength(1);
		expect(gets[0].query.offset).toBe(200);
		expect(gets[0].query.count).toBe(100);
		expect(r.hint).toBeDefined();
		expect(r.hint).toContain("100");
		expect(r.hint).toContain("钳制");
	});

	it("no hint when the request fits within the ceiling", async () => {
		const { cli, pagedLimits } = makeCli(3);
		const r = await listIssuesDetailed(cli, { limit: 50 });
		expect(pagedLimits).toEqual([50]);
		expect(r.hint).toBeUndefined();
	});

	it("offset path: no hint when count fits within the ceiling", async () => {
		const { cli, gets } = makeCli(3);
		const r = await listIssuesDetailed(cli, { offset: 10, limit: 50 });
		expect(gets).toHaveLength(1);
		expect(gets[0].query.count).toBe(50);
		expect(r.hint).toBeUndefined();
	});
});

interface IssuesToolDef {
	name: string;
	parameters?: {
		properties?: Record<string, { description?: string }>;
	};
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ type: string; text: string }] }>;
}

function loadIssuesTool(): IssuesToolDef {
	const defs: IssuesToolDef[] = [];
	register({
		on() {},
		registerTool(def: IssuesToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	} as never);
	const def = defs.find((d) => d.name === "onedev_issue");
	if (!def) throw new Error("onedev_issue not registered");
	return def;
}

describe("onedev_issues tool parameter schema (#40)", () => {
	it("exposes offset parameter for single-page windowing", () => {
		const tool = loadIssuesTool();
		const props = tool.parameters?.properties;
		expect(props?.offset).toBeDefined();
		expect(props?.offset?.description).toContain("0-based offset for single-page windowing");
	});
});

describe("onedev_issues tool execution with offset (#40)", () => {
	interface CapturedRequest {
		url: string;
		offset: string | null;
		count: string | null;
		query: string | null;
	}

	function makeToolMockServer() {
		const requests: CapturedRequest[] = [];
		const server = http.createServer((req, res) => {
			const parsed = new URL(req.url ?? "/", "http://mock");
			if (parsed.pathname === "/~api/issues") {
				requests.push({
					url: req.url ?? "",
					offset: parsed.searchParams.get("offset"),
					count: parsed.searchParams.get("count"),
					query: parsed.searchParams.get("query"),
				});
				const count = Number(parsed.searchParams.get("count") ?? 10);
				const issues = Array.from({ length: Math.min(count, 5) }, (_v, i) => ({
					id: 100 + i,
					number: i + 1,
					title: `Issue ${i + 1}`,
					state: "Open",
					projectId: 1,
				}));
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(issues));
				return;
			}
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "not found" }));
		});

		return {
			requests,
			start: () =>
				new Promise<string>((resolve) => {
					server.listen(0, "127.0.0.1", () => {
						const addr = server.address();
						if (!addr || typeof addr === "string") throw new Error("mock server failed to listen");
						resolve(`http://127.0.0.1:${addr.port}`);
					});
				}),
			stop: () =>
				new Promise<void>((resolve, reject) => {
					server.close((err) => (err ? reject(err) : resolve()));
				}),
		};
	}

	it("passes offset to single-page window request and clamps count > 100", async () => {
		const mock = makeToolMockServer();
		const base = await mock.start();
		const savedServer = process.env.PI_ONEDEV_SERVER;
		const savedToken = process.env.PI_ONEDEV_TOKEN;
		process.env.PI_ONEDEV_TOKEN = "mock-test-token";
		process.env.PI_ONEDEV_SERVER = base;

		try {
			const tool = loadIssuesTool();
			const res = await tool.execute("id-1", {
				action: "list",
				project: "demo/repo",
				offset: 25,
				limit: 150,
			});
			const payload = JSON.parse(res.content[0].text) as {
				returned: number;
				truncated: boolean;
				nextOffset: number | null;
				issues: unknown[];
				hint?: string;
			};

			expect(mock.requests).toHaveLength(1);
			expect(mock.requests[0].offset).toBe("25");
			expect(mock.requests[0].count).toBe("100");
			expect(payload.hint).toBeDefined();
			expect(payload.hint).toContain("100");
			expect(payload.hint).toContain("单页窗口");
		} finally {
			await mock.stop();
			if (savedServer === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
			else process.env.PI_ONEDEV_SERVER = savedServer;
			if (savedToken === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
			else process.env.PI_ONEDEV_TOKEN = savedToken;
		}
	});

	it("passes offset without clamping hint when limit fits within 100", async () => {
		const mock = makeToolMockServer();
		const base = await mock.start();
		const savedServer = process.env.PI_ONEDEV_SERVER;
		const savedToken = process.env.PI_ONEDEV_TOKEN;
		process.env.PI_ONEDEV_TOKEN = "mock-test-token";
		process.env.PI_ONEDEV_SERVER = base;

		try {
			const tool = loadIssuesTool();
			const res = await tool.execute("id-2", {
				action: "list",
				project: "demo/repo",
				offset: 0,
				limit: 50,
			});
			const payload = JSON.parse(res.content[0].text) as {
				returned: number;
				truncated: boolean;
				nextOffset: number | null;
				issues: unknown[];
				hint?: string;
			};

			expect(mock.requests).toHaveLength(1);
			expect(mock.requests[0].offset).toBe("0");
			expect(mock.requests[0].count).toBe("50");
			expect(payload.hint).toBeUndefined();
		} finally {
			await mock.stop();
			if (savedServer === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
			else process.env.PI_ONEDEV_SERVER = savedServer;
			if (savedToken === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
			else process.env.PI_ONEDEV_TOKEN = savedToken;
		}
	});
});
