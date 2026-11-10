/**
 * 假 OneDev `/issues` 服务（真 HTTP，127.0.0.1 随机端口）——pi-onedev#96 的判据基座。
 *
 * 与 `test/scoping.test.ts` 里那个"正则扫关键词语"的 mock 的本质区别：
 * 本服务把 `query` 当**语法**交给 `issue-query-eval.ts` 求值，语法错即 406。
 * 因此"实现把 query 写坏"必然表现为**响亮失败**，而不是命中同一批行的静默绿。
 *
 * 它同时是**请求计数器**：`requests` 记录每一次真实 HTTP 往返，`#96` 的验收轴 1
 * （请求数上界）就断言在这份日志上，而不是断言"变快了"。
 *
 * 覆盖端点（只覆盖 ready 用到的面）：
 *   GET /~api/issues?query&offset&count   → 服务端过滤 + 分页
 *   GET /~api/issues/{id}                 → 单票（阻塞邻居状态判定）
 *   GET /~api/issues/{id}/links           → 该票全部 link 边
 *   GET /~api/issues/{id}/fields          → { Assignees }（对账用的逐票真相）
 *   GET /~api/users/me                    → 恒等用户
 */
import http from "node:http";

import type { OneDevClientContract } from "../../src/runtime/contract.js";
import {
	closeBusinessClient,
	startBusinessClient,
	stopServer,
} from "./business-runtime-fixture.js";
import {
	type EvalIssue,
	type EvalLink,
	LinkSpecNotFound,
	QueryError,
	evaluateIssueQuery,
} from "./issue-query-eval.js";

export interface FakeIssuesOptions {
	issues: EvalIssue[];
	links?: EvalLink[];
}

interface FakeRequest {
	method: string;
	/** Pathname as seen by the server, e.g. `/~api/issues/10/links`. */
	path: string;
	/** Decoded `query` param (`""` when absent). */
	query: string;
	params: Record<string, string>;
}

export interface FakeIssuesServer {
	/** 真实 UDS 客户端（业务夹具；daemon 由 business-runtime-fixture 复用）。 */
	cli: OneDevClientContract;
	/** 假上游 base（工具层用例按它写 0600 配置）。 */
	base: string;
	/** Every real HTTP round-trip, in order. */
	requests: FakeRequest[];
	/** `GET /issues` queries only, in order (readability for query-shape assertions). */
	queries: string[];
	setIssues(next: EvalIssue[]): void;
	/** Run an arbitrary query against the fixture world through the real HTTP path. */
	runQuery(query: string): Promise<number[]>;
	/** Per-issue `/fields` truth (`GET /issues/{id}/fields`), the reconciliation oracle. */
	fieldsAssignees(id: number): Promise<string[]>;
	reset(): void;
	close(): Promise<void>;
}

export async function startFakeIssues(opts: FakeIssuesOptions): Promise<FakeIssuesServer> {
	const state: {
		issues: EvalIssue[];
		links: EvalLink[];
		requests: FakeRequest[];
		queries: string[];
	} = {
		issues: [...opts.issues],
		links: [...(opts.links ?? [])],
		requests: [],
		queries: [],
	};

	const reply = (res: http.ServerResponse, code: number, body: unknown) => {
		res.writeHead(code, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://fake-onedev");
		const params = Object.fromEntries(url.searchParams.entries());
		state.requests.push({
			method: req.method ?? "GET",
			path: url.pathname,
			query: url.searchParams.get("query") ?? "",
			params,
		});

		if (!req.headers.authorization || req.headers.authorization === "Basic Og==")
			return reply(res, 401, { error: "unauthorized" });
		if (url.pathname === "/~api/users/me") return reply(res, 200, { id: 1, name: "fixture-user" });

		if (url.pathname === "/~api/issues" && req.method === "GET") {
			const query = url.searchParams.get("query") ?? "";
			state.queries.push(query);
			let rows: EvalIssue[];
			try {
				rows = query.length > 0 ? evaluateIssueQuery(query, state) : [...state.issues];
			} catch (err) {
				// 语法错（406）与「实例缺该 link spec 名」（live 实测 500 Link spec not found）
				// 同形回放：状态码即真服务端状态码，实现侧不能只认其中一个。
				if (err instanceof QueryError || err instanceof LinkSpecNotFound)
					return reply(res, err.status, { error: err.message });
				throw err;
			}
			const offset = Number(url.searchParams.get("offset") ?? "0") || 0;
			const count = Number(url.searchParams.get("count") ?? "100") || 100;
			return reply(
				res,
				200,
				rows.slice(offset, offset + count).map((i) => ({
					id: i.id,
					number: i.number,
					title: i.title,
					state: i.state,
					projectId: 1,
					assignees: i.assignees ?? [],
				}))
			);
		}

		const fields = /^\/~api\/issues\/(\d+)\/fields$/.exec(url.pathname);
		if (fields && req.method === "GET") {
			const id = Number(fields[1]);
			const hit = state.issues.find((i) => i.id === id);
			if (!hit) return reply(res, 404, {});
			return reply(res, 200, { Assignees: hit.assignees ?? [] });
		}

		const links = /^\/~api\/issues\/(\d+)\/links$/.exec(url.pathname);
		if (links && req.method === "GET") {
			const id = Number(links[1]);
			if (!state.issues.some((i) => i.id === id)) return reply(res, 404, {});
			return reply(
				res,
				200,
				state.links.filter((l) => l.sourceId === id || l.targetId === id)
			);
		}

		const one = /^\/~api\/issues\/(\d+)$/.exec(url.pathname);
		if (one && req.method === "GET") {
			const hit = state.issues.find((i) => i.id === Number(one[1]));
			if (!hit) return reply(res, 404, {});
			return reply(res, 200, {
				id: hit.id,
				number: hit.number,
				title: hit.title,
				state: hit.state,
				assignees: hit.assignees ?? [],
			});
		}

		return reply(res, 404, {});
	});

	const port = await new Promise<number>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr === null || typeof addr === "string") throw new Error("fake server not ready");
			resolve(addr.port);
		});
	});

	const base = `http://127.0.0.1:${port}`;
	const cli = await startBusinessClient({ server: base });

	return {
		base,
		cli,
		requests: state.requests,
		queries: state.queries,
		setIssues(next) {
			state.issues = [...next];
		},
		async runQuery(query) {
			const rows = await cli.get<{ id: number }[]>("/issues", { query, offset: 0, count: 100 });
			return rows.map((r) => r.id);
		},
		async fieldsAssignees(id) {
			const f = await cli.get<{ Assignees?: unknown }>(`/issues/${id}/fields`);
			const raw = f.Assignees;
			const list = Array.isArray(raw) ? raw.filter((v) => typeof v === "string") : [];
			return list as string[];
		},
		reset() {
			state.requests.length = 0;
			state.queries.length = 0;
		},
		close: async () => {
			closeBusinessClient(cli);
			await stopServer(server);
		},
	};
}
