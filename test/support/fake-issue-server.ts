/**
 * 通用假 OneDev issue 服务（真 HTTP / 127.0.0.1 随机端口）—— pi-onedev#90 / #94 / #69 / #66
 * 四个读改写轴共用的判据基座。
 *
 * 与 `fake-issues-server.ts`（#96 ready 专用、只读）的分工：
 *   - 本服务把 `query` 交给**同一份** `issue-query-eval.ts` 求值，因此
 *     `any "Parent Issue" matching (…)` / `any "Sub Issues" matching (…)` 的方向性
 *     是按**语法**判的，改坏 query 会得到 406 而不是"静默零行"。
 *   - 本服务额外记录**写请求体**（title / description / confidential /
 *     state-transitions / create），让"字段真的透传到 HTTP"成为可断言事实，
 *     而不是"函数签名里有这个参数"。
 *
 * 覆盖端点：
 *   GET  /~api/users/me
 *   GET  /~api/projects/{id}
 *   GET  /~api/issues?query&offset&count
 *   GET  /~api/issues/{id}            （单票 wire；描述/计数可配）
 *   GET  /~api/issues/{id}/fields
 *   GET  /~api/issues/{id}/comments
 *   GET  /~api/issues/{id}/links
 *   POST /~api/issues                 （create）
 *   POST /~api/issues/{id}/title | /description | /confidential | /state-transitions
 */
import http from "node:http";

import { OneDevClient } from "../../dist/client.js";
import {
	type EvalIssue,
	type EvalLink,
	QueryError,
	evaluateIssueQuery,
} from "./issue-query-eval.js";

/** 一条 fixture 工单：wire 形状 + 分组字段（描述/计数/评论由测试按需覆盖）。 */
export interface FakeIssue extends EvalIssue {
	description?: string;
	/** 额外的 wire 字段（uuid / numberScopeId 等，用于「不得泄漏」断言的负控）。 */
	extra?: Record<string, unknown>;
	/** 覆盖默认 reaction 计数（默认全部为 0）。 */
	counts?: Record<string, number>;
	comments?: { id: number; userId?: number; date?: string; content: string }[];
}

interface FakeIssueRequest {
	method: string;
	path: string;
	query: string;
	body: string;
}

export interface FakeIssueServerOptions {
	issues: FakeIssue[];
	links?: EvalLink[];
	/** 每个项目路径对应的数字 projectId（默认按出现顺序从 1 开始分配）。 */
	projectIds?: Record<string, number>;
	/** state-transitions 的失败注入：返回非 null 时以该状态码 + 该 body 拒绝。 */
	transitionFailure?: { status: number; body: string } | null;
	/**
	 * 模拟工作流 `promptFields` 强约束：body.fields 未给这些字段之一 ⇒ 400
	 * `Field "<name>" is required for this transition`（#69 的判据形态）。
	 */
	requireTransitionFields?: string[];
	/** 模拟"服务端回了 200 但密级没变"（#66 的写后回读校验判据）。 */
	ignoreConfidential?: boolean;
}

export interface FakeIssueServer {
	base: string;
	cli: OneDevClient;
	requests: FakeIssueRequest[];
	issues: FakeIssue[];
	links: EvalLink[];
	/** POST /issues 收到的请求体（create）。 */
	creates: Record<string, unknown>[];
	/** POST /issues/{id}/confidential 收到的原始请求体。 */
	confidentialPosts: { id: number; body: string }[];
	/** POST /issues/{id}/state-transitions 收到的 JSON 体。 */
	transitions: { id: number; body: Record<string, unknown> }[];
	confidentialOf(id: number): boolean;
	setTransitionFailure(next: { status: number; body: string } | null): void;
	reset(): void;
	stop(): Promise<void>;
}

const DEFAULT_COUNTS: Record<string, number> = {
	commentCount: 0,
	voteCount: 0,
	thumbsUpCount: 0,
	thumbsDownCount: 0,
	smileCount: 0,
	tadaCount: 0,
	confusedCount: 0,
	heartCount: 0,
	eyesCount: 0,
	tickCount: 0,
	progress: 0,
	descriptionRevisionCount: 0,
};

export async function startFakeIssueServer(opts: FakeIssueServerOptions): Promise<FakeIssueServer> {
	const issues: FakeIssue[] = opts.issues.map((i) => ({ ...i }));
	const links: EvalLink[] = [...(opts.links ?? [])];
	const requests: FakeIssueRequest[] = [];
	const creates: Record<string, unknown>[] = [];
	const confidentialPosts: { id: number; body: string }[] = [];
	const transitions: { id: number; body: Record<string, unknown> }[] = [];
	const confidential = new Map<number, boolean>();
	let transitionFailure = opts.transitionFailure ?? null;
	const requiredFields = opts.requireTransitionFields ?? [];
	const ignoreConfidential = opts.ignoreConfidential === true;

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
	const replyText = (res: http.ServerResponse, code: number, body: string) => {
		res.writeHead(code, { "content-type": "text/plain" });
		res.end(body);
	};
	const readBody = (req: http.IncomingMessage, cb: (b: string) => void) => {
		let body = "";
		req.on("data", (c: Buffer) => {
			body += c.toString();
		});
		req.on("end", () => cb(body));
	};

	const wireOf = (i: FakeIssue): Record<string, unknown> => ({
		id: i.id,
		number: i.number,
		title: i.title,
		state: i.state,
		projectId: projectIds[i.projectPath],
		description: i.description ?? null,
		confidential: confidential.get(i.id) ?? false,
		...(i.counts ?? DEFAULT_COUNTS),
		...(i.extra ?? {}),
	});

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://fake-onedev");
		const path = url.pathname;
		const query = url.searchParams.get("query") ?? "";
		const record: FakeIssueRequest = { method: req.method ?? "GET", path, query, body: "" };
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
			let rows: FakeIssue[];
			try {
				rows = evaluateIssueQuery(query, { issues, links }) as FakeIssue[];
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

		if (path === "/~api/issues" && req.method === "POST") {
			readBody(req, (b) => {
				record.body = b;
				const body = JSON.parse(b) as Record<string, unknown>;
				creates.push(body);
				const projectPath = pathOfId.get(Number(body.projectId)) ?? paths[0];
				const id = Math.max(0, ...issues.map((i) => i.id)) + 1;
				const number = Math.max(0, ...issues.map((i) => i.number)) + 1;
				const created: FakeIssue = {
					id,
					number,
					title: String(body.title ?? ""),
					state: "Open",
					projectPath,
					description: typeof body.description === "string" ? body.description : undefined,
				};
				issues.push(created);
				if (body.confidential === true) confidential.set(id, true);
				reply(res, 200, id);
			});
			return;
		}

		const confidentialEndpoint = /^\/~api\/issues\/(\d+)\/confidential$/.exec(path);
		if (confidentialEndpoint && req.method === "POST") {
			const id = Number(confidentialEndpoint[1]);
			readBody(req, (b) => {
				record.body = b;
				confidentialPosts.push({ id, body: b });
				if (!ignoreConfidential) confidential.set(id, b.trim() === "true");
				res.writeHead(200, { "content-type": "application/json" });
				res.end("");
			});
			return;
		}

		const transitionsEndpoint = /^\/~api\/issues\/(\d+)\/state-transitions$/.exec(path);
		if (transitionsEndpoint && req.method === "POST") {
			const id = Number(transitionsEndpoint[1]);
			readBody(req, (b) => {
				record.body = b;
				if (transitionFailure)
					return replyText(res, transitionFailure.status, transitionFailure.body);
				const body = JSON.parse(b) as Record<string, unknown>;
				const given = (body.fields ?? {}) as Record<string, unknown>;
				const missing = requiredFields.filter((f) => {
					const v = given[f];
					return v === undefined || v === null || v === "";
				});
				if (missing.length > 0)
					return replyText(res, 400, `Field "${missing[0]}" is required for this transition`);
				transitions.push({ id, body });
				const hit = issues.find((i) => i.id === id);
				if (hit) hit.state = String(body.state ?? hit.state);
				res.writeHead(200, { "content-type": "application/json" });
				res.end("");
			});
			return;
		}

		const scalar = /^\/~api\/issues\/(\d+)\/(title|description)$/.exec(path);
		if (scalar && req.method === "POST") {
			const id = Number(scalar[1]);
			const field = scalar[2];
			readBody(req, (b) => {
				record.body = b;
				const hit = issues.find((i) => i.id === id);
				if (hit && field === "title") hit.title = b;
				if (hit && field === "description") hit.description = b;
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("");
			});
			return;
		}

		const sub = /^\/~api\/issues\/(\d+)\/(fields|comments|links)$/.exec(path);
		if (sub && req.method === "GET") {
			const id = Number(sub[1]);
			const hit = issues.find((i) => i.id === id);
			if (!hit) return reply(res, 404, {});
			if (sub[2] === "fields") return reply(res, 200, { Assignees: [] });
			if (sub[2] === "comments") return reply(res, 200, hit.comments ?? []);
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
	const cli = new OneDevClient({
		name: "fixture",
		server: base,
		token: "fixture-token-0123456789",
	});

	return {
		base,
		cli,
		requests,
		issues,
		links,
		creates,
		confidentialPosts,
		transitions,
		confidentialOf: (id) => confidential.get(id) ?? false,
		setTransitionFailure(next) {
			transitionFailure = next;
		},
		reset() {
			requests.length = 0;
			creates.length = 0;
			confidentialPosts.length = 0;
			transitions.length = 0;
		},
		stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
