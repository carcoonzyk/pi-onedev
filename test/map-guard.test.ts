/**
 * Map Guard tests: verifies that closing Sub Issues does not inadvertently
 * leave parent Wayfinder **map** issues closed due to OneDev workflow rules.
 *
 * pi-onedev#153（含 2026-10-26 设计变更）：地图身份锚在**字段**，不在标题 ——
 * 新形态 `Type` 含 `map`，旧形态 `Tags` 含 `wayfinder:map`（存量未迁移）。夹具因此用真
 * 地图标题形态（标题里没有 wayfinder 字样）+ `/issues/{id}/fields` 真相。
 */
import http from "node:http";
import { describe, expect, it } from "vitest";

const { OneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const issuesOps = await import(new URL("../dist/issues.js", import.meta.url).pathname);
const mapGuardOps = await import(new URL("../dist/map-guard.js", import.meta.url).pathname);

interface MockIssue {
	id: number;
	number: number;
	projectId: number;
	title: string;
	state: string;
	/** `GET /issues/{id}/fields` 的真相源（Map Guard 的判据只看这里）。 */
	fields: Record<string, unknown>;
}

/** 地图标记：旧形态（`Tags` 多值，存量地图尚未迁移）+ 新形态（`Type` 含 map）。 */
const MAP_FIELDS: Record<string, unknown> = { Tags: ["wayfinder:map"] };
const MAP_TYPE_FIELDS: Record<string, unknown> = { Type: ["wayfinder", "map"] };

interface MockLink {
	id: number;
	sourceId: number;
	targetId: number;
	specId: number;
}

interface MockEnv {
	server: http.Server;
	issues: Map<number, MockIssue>;
	links: Map<number, MockLink[]>;
	transitionLog: { issueId: number; state: string }[];
}

function handleGet(
	url: URL,
	res: http.ServerResponse,
	issues: Map<number, MockIssue>,
	links: Map<number, MockLink[]>
): boolean {
	const reply = (code: number, body: unknown) => {
		res.writeHead(code, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};

	if (url.pathname === "/~api/users/me") {
		reply(200, { id: 1, name: "testuser" });
		return true;
	}
	if (url.pathname === "/~api/projects/7") {
		reply(200, { id: 7, path: "demo/proj", name: "proj" });
		return true;
	}
	if (url.pathname === "/~api/issues") {
		const q = url.searchParams.get("query") ?? "";
		const m = /"Number" is "(\d+)"/.exec(q);
		const num = m ? Number(m[1]) : Number.NaN;
		reply(
			200,
			Array.from(issues.values()).filter((i) => i.number === num)
		);
		return true;
	}

	const detailMatch = /^\/~api\/issues\/(\d+)$/.exec(url.pathname);
	if (detailMatch) {
		const iss = issues.get(Number(detailMatch[1]));
		if (iss) reply(200, iss);
		else reply(404, { error: "not found" });
		return true;
	}

	const linksMatch = /^\/~api\/issues\/(\d+)\/links$/.exec(url.pathname);
	if (linksMatch) {
		reply(200, links.get(Number(linksMatch[1])) ?? []);
		return true;
	}

	const fieldsMatch = /^\/~api\/issues\/(\d+)\/fields$/.exec(url.pathname);
	if (fieldsMatch) {
		reply(200, issues.get(Number(fieldsMatch[1]))?.fields ?? {});
		return true;
	}

	return false;
}

function handlePost(
	url: URL,
	req: http.IncomingMessage,
	res: http.ServerResponse,
	issues: Map<number, MockIssue>,
	transitionLog: { issueId: number; state: string }[]
): boolean {
	const transMatch = /^\/~api\/issues\/(\d+)\/state-transitions$/.exec(url.pathname);
	if (!transMatch) return false;

	const id = Number(transMatch[1]);
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => {
		const parsed = JSON.parse(body || "{}") as { state?: string };
		if (parsed.state) {
			transitionLog.push({ issueId: id, state: parsed.state });
			const iss = issues.get(id);
			if (iss) iss.state = parsed.state;
		}
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("");
	});
	return true;
}

function createMockServer(): MockEnv {
	const issues = new Map<number, MockIssue>([
		[
			1,
			{
				id: 1,
				number: 1,
				projectId: 7,
				// 真标题形态（pi-onedev#84）：不含 wayfinder 字样，身份全在字段里。
				title: "issue 域能力收敛：从「能用」到「无旁路可用」",
				state: "Closed",
				fields: MAP_FIELDS,
			},
		],
		[
			2,
			{
				id: 2,
				number: 2,
				projectId: 7,
				title: "Regular Epic Issue",
				state: "Closed",
				fields: {},
			},
		],
		[
			5,
			{
				id: 5,
				number: 5,
				projectId: 7,
				title: "第二张地图",
				state: "Closed",
				fields: MAP_FIELDS,
			},
		],
		[10, { id: 10, number: 3, projectId: 7, title: "Subtask A", state: "Open", fields: {} }],
		[11, { id: 11, number: 4, projectId: 7, title: "Subtask B", state: "Open", fields: {} }],
		[12, { id: 12, number: 6, projectId: 7, title: "Subtask C", state: "Open", fields: {} }],
	]);

	const links = new Map<number, MockLink[]>([
		[10, [{ id: 101, sourceId: 1, targetId: 10, specId: 1 }]],
		[11, [{ id: 102, sourceId: 1, targetId: 11, specId: 1 }]],
		[12, [{ id: 103, sourceId: 5, targetId: 12, specId: 1 }]],
	]);

	const transitionLog: { issueId: number; state: string }[] = [];

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		if (req.method === "GET" && handleGet(url, res, issues, links)) return;
		if (req.method === "POST" && handlePost(url, req, res, issues, transitionLog)) return;
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "not found" }));
	});

	return { server, issues, links, transitionLog };
}

async function withMockServer(
	fn: (cli: InstanceType<typeof OneDevClient>, env: MockEnv) => Promise<void>
): Promise<void> {
	const env = createMockServer();
	await new Promise<void>((resolve) => env.server.listen(0, resolve));
	const port = (env.server.address() as { port: number }).port;
	const cli = new OneDevClient({ server: `http://127.0.0.1:${port}`, token: "test-token" });
	try {
		await fn(cli, env);
	} finally {
		await new Promise<void>((resolve) => env.server.close(() => resolve()));
	}
}

describe("Map Guard (pi-onedev#34)", () => {
	it("isWayfinderMap reads FIELDS only — Type 含 map（新）或 Tags 含 wayfinder:map（旧）", () => {
		// 新形态：只有 Type，Tags 空。
		expect(mapGuardOps.isWayfinderMap({ fields: MAP_TYPE_FIELDS })).toBe(true);
		// 旧形态：只有 Tags（存量地图，迁移属 #152）。
		expect(mapGuardOps.isWayfinderMap({ fields: MAP_FIELDS })).toBe(true);
		// 非地图角色 / 无关类型。
		expect(mapGuardOps.isWayfinderMap({ fields: { Type: ["wayfinder", "research"] } })).toBe(false);
		expect(mapGuardOps.isWayfinderMap({ fields: { Tags: ["wayfinder:task"] } })).toBe(false);
		expect(mapGuardOps.isWayfinderMap({ fields: {} })).toBe(false);
		// 标题里的 old-style 标记不再决定身份（#153 的反向锁）。
		expect(mapGuardOps.isWayfinderMap({ title: "wayfinder: map" })).toBe(false);
	});

	it("automatically revives closed parent map when sub issue is closed", async () => {
		await withMockServer(async (cli, env) => {
			// Issue #4 (id 11) is child of Map #1 (id 1). Map #1 starts in Closed state.
			const res = await issuesOps.closeIssue(cli, ["demo/proj#4"]);

			expect(res.succeeded).toBe(1);
			expect(res.failed).toBe(0);
			expect(res.hint).toBe(
				"[Map Guard] 检测到父级地图 demo/proj#1 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态"
			);

			// Verify map issue #1 was reopened
			const mapIssue = env.issues.get(1);
			expect(mapIssue?.state).toBe("Open");
			expect(env.transitionLog).toContainEqual({ issueId: 1, state: "Open" });
		});
	});

	it("does not revive parent map when closeMap: true is explicitly passed", async () => {
		await withMockServer(async (cli, env) => {
			const res = await issuesOps.closeIssue(cli, ["demo/proj#4"], { closeMap: true });

			expect(res.succeeded).toBe(1);
			expect(res.hint).toBeUndefined();

			const mapIssue = env.issues.get(1);
			expect(mapIssue?.state).toBe("Closed");
			expect(env.transitionLog.filter((t) => t.issueId === 1)).toHaveLength(0);
		});
	});

	it("does not revive parent map when caller directly requests closing the map itself", async () => {
		await withMockServer(async (cli, env) => {
			// Direct close of map #1
			const iss1 = env.issues.get(1);
			if (iss1) iss1.state = "Open";
			const res = await issuesOps.closeIssue(cli, ["demo/proj#1"]);

			expect(res.succeeded).toBe(1);
			expect(res.hint).toBeUndefined();

			const mapIssue = env.issues.get(1);
			expect(mapIssue?.state).toBe("Closed");
			// The only transition on issue 1 should be to Closed, not reopened
			expect(env.transitionLog.filter((t) => t.issueId === 1 && t.state === "Open")).toHaveLength(
				0
			);
		});
	});

	it("does not revive non-map parent issues", async () => {
		await withMockServer(async (cli, env) => {
			// Link issue 11 to non-map parent issue 2
			env.links.set(11, [{ id: 105, sourceId: 2, targetId: 11, specId: 1 }]);

			const res = await issuesOps.closeIssue(cli, ["demo/proj#4"]);

			expect(res.succeeded).toBe(1);
			expect(res.hint).toBeUndefined();

			const nonMapParent = env.issues.get(2);
			expect(nonMapParent?.state).toBe("Closed");
			expect(env.transitionLog.filter((t) => t.issueId === 2)).toHaveLength(0);
		});
	});

	it("does not send redundant reopen if parent map is already Open", async () => {
		await withMockServer(async (cli, env) => {
			// Map #1 is already Open
			const iss1 = env.issues.get(1);
			if (iss1) iss1.state = "Open";

			const res = await issuesOps.closeIssue(cli, ["demo/proj#4"]);

			expect(res.succeeded).toBe(1);
			expect(res.hint).toBeUndefined();
			expect(env.transitionLog.filter((t) => t.issueId === 1)).toHaveLength(0);
		});
	});

	it("deduplicates revival when multiple sub issues belong to the same parent map", async () => {
		await withMockServer(async (cli, env) => {
			// Both issue 10 (number 3) and issue 11 (number 4) point to map 1
			const res = await issuesOps.closeIssue(cli, ["demo/proj#3", "demo/proj#4"]);

			expect(res.succeeded).toBe(2);
			expect(res.hint).toBe(
				"[Map Guard] 检测到父级地图 demo/proj#1 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态"
			);

			// Reopened only once
			const mapReopens = env.transitionLog.filter((t) => t.issueId === 1 && t.state === "Open");
			expect(mapReopens).toHaveLength(1);
		});
	});

	it("revives multiple distinct maps and formats them together", async () => {
		await withMockServer(async (cli, env) => {
			// Issue 10 belongs to map 1, Issue 12 belongs to map 5
			const res = await issuesOps.closeIssue(cli, ["demo/proj#3", "demo/proj#6"]);

			expect(res.succeeded).toBe(2);
			expect(res.hint).toContain("demo/proj#1");
			expect(res.hint).toContain("demo/proj#5");

			expect(env.issues.get(1)?.state).toBe("Open");
			expect(env.issues.get(5)?.state).toBe("Open");
		});
	});

	it("survives link fetch failures gracefully without aborting close", async () => {
		await withMockServer(async (cli, env) => {
			// Break link endpoint for issue 11
			env.links.delete(11);

			const res = await issuesOps.closeIssue(cli, ["demo/proj#4"]);

			expect(res.succeeded).toBe(1);
			expect(res.failed).toBe(0);
			expect(res.hint).toBeUndefined();
		});
	});
});
