/**
 * 假 OneDev **链接面** 服务（真 HTTP / 127.0.0.1 随机端口）—— pi-onedev#91 的判据基座。
 *
 * 与 `fake-issue-server.ts` 的分工：#69/#61 的那台不提供 `POST /issue-links` /
 * `DELETE /issue-links/{id}`，于是「自环守卫真的没写边」只能断言在**实现自己的返回**上。
 * 本服务把 link 表做成**可变真状态**：写端点真的落库、删除真的移除，因此
 *   - 自环被拒后「回读全边数量不变」是**服务端事实**，不是借口；
 *   - 「remove relation 后为空集」也是回读出的 0，不是返回值自嗨。
 *
 * 覆盖端点：
 *   GET    /~api/users/me
 *   GET    /~api/projects                       （path→id 映射）
 *   GET    /~api/projects/{id}
 *   GET    /~api/issues?query&offset&count      （交给 `issue-query-eval.ts` 按语法求值）
 *   GET    /~api/issues/{id}                    （单票 wire：id/number/state/projectId）
 *   GET    /~api/issues/{id}/links             （该票全部入边 + 出边）
 *   POST   /~api/issue-links                    （真落库；body 原样留存）
 *   DELETE /~api/issue-links/{id}               （真删除）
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
	QueryError,
	evaluateIssueQuery,
} from "./issue-query-eval.js";

export interface FakeLinksOptions {
	issues: EvalIssue[];
	links?: EvalLink[];
	/** 项目路径 → 数字 projectId（默认按出现顺序从 1 开始分配）。 */
	projectIds?: Record<string, number>;
}

/** `POST /issue-links` 收到的请求体（「内部换算成 source/target 角色」的唯一可断言事实）。 */
interface FakeLinkPost {
	sourceId: number;
	targetId: number;
	specId: number;
}

interface FakeLinksRequest {
	method: string;
	path: string;
	query: string;
	body: string;
}

export interface FakeLinksServer {
	/** 真实 UDS 客户端（业务夹具；daemon 由 business-runtime-fixture 复用）。 */
	cli: OneDevClientContract;
	/** 假上游 base（工具层用例按它写 0600 配置）。 */
	base: string;
	/** 活着的工单表（就地改 `state` 即可模拟状态流转，供 peerState 对账反证）。 */
	issues: EvalIssue[];
	/** 活着的 link 表（服务端真相；测试直接读以做精确计数）。 */
	links: EvalLink[];
	posts: FakeLinkPost[];
	deletes: number[];
	requests: FakeLinksRequest[];
	/** 某票在服务端的**全部**关联边（source 或 target），即「全边数量」的真相源。 */
	edgesOf(id: number): EvalLink[];
	stop(): Promise<void>;
}

export async function startFakeLinksServer(opts: FakeLinksOptions): Promise<FakeLinksServer> {
	const issues: EvalIssue[] = opts.issues.map((i) => ({ ...i }));
	const links: EvalLink[] = [...(opts.links ?? [])];
	const posts: FakeLinkPost[] = [];
	const deletes: number[] = [];
	const requests: FakeLinksRequest[] = [];

	const paths = [...new Set(issues.map((i) => i.projectPath))];
	const projectIds: Record<string, number> =
		opts.projectIds ??
		Object.fromEntries(paths.map((p, idx) => [p, opts.projectIds?.[p] ?? idx + 1]));
	const pathOfId = new Map<number, string>(
		Object.entries(projectIds).map(([p, id]) => [Number(id), p] as const)
	);

	const reply = (res: http.ServerResponse, code: number, body: unknown) => {
		res.writeHead(code, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};
	const replyEmpty = (res: http.ServerResponse, code: number) => {
		res.writeHead(code, { "content-type": "application/json" });
		res.end("");
	};
	const readBody = (req: http.IncomingMessage, cb: (b: string) => void) => {
		let body = "";
		req.on("data", (c: Buffer) => {
			body += c.toString();
		});
		req.on("end", () => cb(body));
	};

	const wireOf = (i: EvalIssue): Record<string, unknown> => ({
		id: i.id,
		number: i.number,
		title: i.title,
		state: i.state,
		projectId: projectIds[i.projectPath],
	});

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://fake-onedev");
		const path = url.pathname;
		const query = url.searchParams.get("query") ?? "";
		const record: FakeLinksRequest = { method: req.method ?? "GET", path, query, body: "" };
		requests.push(record);

		if (!req.headers.authorization) return reply(res, 401, { error: "unauthorized" });
		if (path === "/~api/users/me") return reply(res, 200, { id: 1, name: "fixture-user" });

		if (path === "/~api/projects" && req.method === "GET")
			return reply(
				res,
				200,
				[...pathOfId.entries()].map(([id, p]) => ({ id, path: p, name: p }))
			);

		const project = /^\/~api\/projects\/(\d+)$/.exec(path);
		if (project && req.method === "GET") {
			const id = Number(project[1]);
			const p = pathOfId.get(id);
			if (!p) return reply(res, 404, {});
			return reply(res, 200, { id, path: p, name: p });
		}

		if (path === "/~api/issues" && req.method === "GET") {
			let rows: EvalIssue[];
			try {
				rows = evaluateIssueQuery(query, { issues, links });
			} catch (err) {
				if (err instanceof QueryError) return reply(res, err.status, { error: err.message });
				throw err;
			}
			const offset = Number(url.searchParams.get("offset") ?? "0") || 0;
			const count = Number(url.searchParams.get("count") ?? "100") || 100;
			return reply(
				res,
				200,
				rows.slice(offset, offset + count).map((i) => wireOf(i))
			);
		}

		// 真落库：整条链路的判据（是否写、写到哪个方向）由此成为服务端事实。
		if (path === "/~api/issue-links" && req.method === "POST") {
			readBody(req, (b) => {
				record.body = b;
				const body = JSON.parse(b) as FakeLinkPost;
				const post: FakeLinkPost = {
					sourceId: Number(body.sourceId),
					targetId: Number(body.targetId),
					specId: Number(body.specId),
				};
				posts.push(post);
				if (
					!issues.some((i) => i.id === post.sourceId) ||
					!issues.some((i) => i.id === post.targetId)
				)
					return reply(res, 400, { error: "unknown issue id" });
				const id = Math.max(0, ...links.map((l) => l.id)) + 1;
				links.push({ id, ...post });
				return reply(res, 200, id);
			});
			return;
		}

		const unlink = /^\/~api\/issue-links\/(\d+)$/.exec(path);
		if (unlink && req.method === "DELETE") {
			const id = Number(unlink[1]);
			const idx = links.findIndex((l) => l.id === id);
			if (idx < 0) return reply(res, 404, {});
			links.splice(idx, 1);
			deletes.push(id);
			return replyEmpty(res, 200);
		}

		const sub = /^\/~api\/issues\/(\d+)\/links$/.exec(path);
		if (sub && req.method === "GET") {
			const id = Number(sub[1]);
			if (!issues.some((i) => i.id === id)) return reply(res, 404, {});
			return reply(
				res,
				200,
				links.filter((l) => l.sourceId === id || l.targetId === id)
			);
		}

		const one = /^\/~api\/issues\/(\d+)$/.exec(path);
		if (one && req.method === "GET") {
			const hit = issues.find((i) => i.id === Number(one[1]));
			if (!hit) return reply(res, 404, {});
			return reply(res, 200, wireOf(hit));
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
		issues,
		links,
		posts,
		deletes,
		requests,
		edgesOf: (id) => links.filter((l) => l.sourceId === id || l.targetId === id),
		stop: async () => {
			closeBusinessClient(cli);
			await stopServer(server);
		},
	};
}
