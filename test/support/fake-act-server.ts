/**
 * 假 OneDev **act 面**服务（真 HTTP / 127.0.0.1 随机端口）—— pi-onedev#64 / #65 / #73 共用基座。
 *
 * 与既有两个夹具的分工：
 *   - `fake-issue-server.ts`：issue 读写 + query 语法求值（#90/#94/#69/#66）；
 *   - `fake-issues-server.ts`：ready 只读（#96）；
 *   - **本文件**：附件（二进制）、变更审计流、迭代排期、工时、契约自省。这三票的判据
 *     全在"服务端到底收到了什么字节/什么形状"，因此本服务把**原始请求体字节**
 *     （`bodyBytes`）与 **content-type** 原样留存，供断言"真发的是 octet-stream"。
 *
 * 覆盖端点：
 *   GET  /~api/users/me
 *   GET  /~api/projects            （path→id 映射）
 *   GET  /~api/projects/{id}
 *   GET  /~api/issues?query&offset&count      （只认 `"Project" is` / `"Number" is`）
 *   GET  /~api/issues/{id}
 *   GET  /~api/issues/{id}/fields
 *   GET  /~api/issues/{id}/changes
 *   GET  /~api/issues/{id}/iterations     POST /~api/issues/{id}/iterations
 *   GET  /~api/issues/{id}/works
 *   POST /~api/issues/{id}/attachments/{name}   （application/octet-stream）
 *   POST /~api/issues/{id}/own-estimated-time   （裸 JSON 整数）
 *   POST /~api/issue-works
 *   GET  /~api/iterations/{id}
 *   GET  /~api/tod/get-valid-issue-fields
 *   GET  /~api/tod/get-valid-issue-links
 *   GET  /~api/tod/get-issue-query-description
 *   GET  /~api/tod/get-commit-message-requirement
 *   GET  /~api/settings/issue
 *
 * `missingRoutes` 可把任意端点族打成 404（模拟旧版本实例）；`settingsStatus` /
 * `estimateStatus` / `workStatus` 用于注入 403 / 406。
 */
import http from "node:http";

import type { OneDevClientContract } from "../../src/runtime/contract.js";
import {
	closeBusinessClient,
	startBusinessClient,
	stopServer,
} from "./business-runtime-fixture.js";

interface FakeActIssue {
	id: number;
	number: number;
	title: string;
	state: string;
	projectPath: string;
	description?: string;
}

export interface FakeActOptions {
	issues: FakeActIssue[];
	/** issue id → comments 数组（附件回取的 markdown 扫描面，pi-onedev#192）。 */
	comments?: Record<number, unknown[]>;
	/** 附件名 → 字节（`GET /~downloads/...` 的真实响应体，pi-onedev#192）。 */
	files?: Record<string, Buffer>;
	/** 只声明 content-length 却不发正文的附件名（64 MiB 预检判据，pi-onedev#192）。 */
	oversize?: string[];
	/** issue id → changes 数组（原样回吐，用于审计归一判据）。 */
	changes?: Record<number, unknown[]>;
	iterations?: { id: number; name: string; closed?: boolean }[];
	/** issue id → 所属迭代 id 列表。 */
	issueIterations?: Record<number, number[]>;
	/** issue id → works 数组（原样回吐）。 */
	issueWorks?: Record<number, unknown[]>;
	/** `/settings/issue` 的 fieldSpecs（管理员视图）。 */
	fieldSpecs?: unknown[];
	stateSpecs?: string[];
	timeTrackingSetting?: Record<string, unknown>;
	/** `/tod/get-valid-issue-fields` 的响应体。 */
	validIssueFields?: Record<string, unknown>;
	validIssueLinks?: string[];
	queryDescription?: string;
	commitRequirement?: string | null;
	/** 让这些端点族 404（"endpoint" = tod | settings | changes | works | attachments | iterations）。 */
	missingRoutes?: string[];
	/** `/settings/issue` 状态码（403 = 非管理员）。 */
	settingsStatus?: number;
	/** 预估工时端点状态码（406 = 无订阅）。 */
	estimateStatus?: number;
	/** 工时写入端点状态码（406 = 无订阅 / 时间跟踪未启用）。 */
	workStatus?: number;
	/** 工时写入失败时的服务端原话（能力识别只能依据原话，不许臆造）。 */
	workStatusMessage?: string;
	/** 排期端点状态码（406 = 迭代不在项目层级内）。 */
	iterationsStatus?: number;
}

interface FakeActRequest {
	method: string;
	path: string;
	query: string;
	contentType: string | null;
	bodyText: string;
	bodyBytes: Buffer;
}

export interface FakeActServer {
	base: string;
	/** 真实 UDS 客户端（业务夹具；daemon 由 business-runtime-fixture 复用）。 */
	cli: OneDevClientContract;
	requests: FakeActRequest[];
	/** 上传端点收到的请求（字节级判据）。 */
	uploads: { issueId: number; name: string; contentType: string | null; bytes: Buffer }[];
	/** `/~downloads/...` 收到的请求（附件回取判据：路径 + 走的哪把凭证）。 */
	downloads: { path: string; authorization: string | null }[];
	/** POST /issues/{id}/iterations 的解析体（原样：数组）。 */
	iterationsPosts: { issueId: number; body: unknown }[];
	/** POST /issues/{id}/own-estimated-time 的**原始**体（裸整数，不能是 JSON 对象）。 */
	estimatePosts: { issueId: number; raw: string }[];
	/** POST /issue-works 的解析体。 */
	workPosts: Record<string, unknown>[];
	/** POST /issues/{id}/attachments 的服务端最终名（模拟同名 `_2` 去重）。 */
	setUploadedName(name: string): void;
	issueIterationsOf(id: number): number[];
	reset(): void;
	stop(): Promise<void>;
}

const PROJECT_ID = 11;

export async function startFakeActServer(opts: FakeActOptions): Promise<FakeActServer> {
	const issues: FakeActIssue[] = opts.issues.map((i) => ({ ...i }));
	const comments = opts.comments ?? {};
	const files = opts.files ?? {};
	const oversize = new Set(opts.oversize ?? []);
	const changes = opts.changes ?? {};
	const iterations = opts.iterations ?? [];
	const issueIterations: Record<number, number[]> = { ...(opts.issueIterations ?? {}) };
	const works: Record<number, unknown[]> = { ...(opts.issueWorks ?? {}) };
	const fieldSpecs = opts.fieldSpecs ?? [];
	const stateSpecs = opts.stateSpecs ?? ["Open", "Closed"];
	const timeTrackingSetting = opts.timeTrackingSetting ?? null;
	const validIssueFields = opts.validIssueFields ?? {};
	const validIssueLinks = opts.validIssueLinks ?? [];
	const queryDescription = opts.queryDescription ?? "issueQuery : criteria";
	const commitRequirement = opts.commitRequirement ?? null;
	const missing = new Set(opts.missingRoutes ?? []);
	const settingsStatus = opts.settingsStatus;
	const estimateStatus = opts.estimateStatus;
	const workStatus = opts.workStatus;
	const workStatusMessage = opts.workStatusMessage;
	const iterationsStatus = opts.iterationsStatus;

	const requests: FakeActRequest[] = [];
	const uploads: FakeActServer["uploads"] = [];
	const downloads: FakeActServer["downloads"] = [];
	const iterationsPosts: FakeActServer["iterationsPosts"] = [];
	const estimatePosts: FakeActServer["estimatePosts"] = [];
	const workPosts: Record<string, unknown>[] = [];
	let uploadedNameOverride: string | null = null;

	const reply = (res: http.ServerResponse, code: number, body: unknown) => {
		res.writeHead(code, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};
	const replyText = (res: http.ServerResponse, code: number, body: string) => {
		res.writeHead(code, { "content-type": "text/plain" });
		res.end(body);
	};
	const replyEmpty = (res: http.ServerResponse) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end("");
	};
	const collect = (req: http.IncomingMessage, cb: (b: Buffer) => void) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => cb(Buffer.concat(chunks)));
	};

	const wireOf = (i: FakeActIssue) => ({
		id: i.id,
		number: i.number,
		title: i.title,
		state: i.state,
		projectId: PROJECT_ID,
		// 附件组 = issue UUID（服务端 Issue.getUUID，pi-onedev#192 的 attachmentGroup 来源）
		uuid: `uuid-${i.id}`,
		description: i.description ?? null,
	});

	const parseQuery = (query: string) => {
		const project = /"Project" is "([^"]+)"/.exec(query)?.[1] ?? null;
		const number = /"Number" is "(\d+)"/.exec(query)?.[1];
		return { project, number: number === undefined ? null : Number(number) };
	};

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://fake-onedev");
		const path = url.pathname;
		collect(req, (bytes) => {
			const record: FakeActRequest = {
				method: req.method ?? "GET",
				path,
				query: url.searchParams.get("query") ?? "",
				contentType: req.headers["content-type"] ?? null,
				bodyText: bytes.toString("utf8"),
				bodyBytes: bytes,
			};
			requests.push(record);
			handle(req, res, url, path, record);
		});
	});

	const handle = (
		req: http.IncomingMessage,
		res: http.ServerResponse,
		url: URL,
		path: string,
		record: FakeActRequest
	) => {
		if (!req.headers.authorization) return reply(res, 401, { error: "unauthorized" });
		const method = req.method ?? "GET";

		if (path === "/~api/users/me") return reply(res, 200, { id: 1, name: "fixture-user" });
		if (path === "/~api/projects" && method === "GET")
			return reply(res, 200, [{ id: PROJECT_ID, path: issues[0]?.projectPath ?? "demo/proj" }]);
		if (path === `/~api/projects/${PROJECT_ID}` && method === "GET")
			return reply(res, 200, {
				id: PROJECT_ID,
				path: issues[0]?.projectPath ?? "demo/proj",
				timeTracking: false,
			});

		if (path === "/~api/issues" && method === "GET") {
			const { project, number } = parseQuery(record.query);
			let rows = issues;
			if (project !== null) rows = rows.filter((i) => i.projectPath === project);
			if (number !== null) rows = rows.filter((i) => i.number === number);
			const offset = Number(url.searchParams.get("offset") ?? "0") || 0;
			const count = Number(url.searchParams.get("count") ?? "100") || 100;
			return reply(res, 200, rows.slice(offset, offset + count).map(wireOf));
		}

		// 附件**下载**（站点路径，不在 /~api 下）：真实服务会给 content-length + octet-stream。
		const download = /^\/~downloads\/projects\/(\d+)\/attachments\/([^/]+)\/(.+)$/.exec(path);
		if (download && method === "GET") {
			downloads.push({ path, authorization: req.headers.authorization ?? null });
			const name = decodeURIComponent(download[3] as string);
			if (oversize.has(name)) {
				res.writeHead(200, {
					"content-type": "application/octet-stream",
					"content-length": String(64 * 1024 * 1024 + 1),
				});
				return res.end();
			}
			const bytes = files[name];
			if (bytes === undefined) return reply(res, 404, { error: "Not Found" });
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-length": String(bytes.length),
			});
			return res.end(bytes);
		}

		const commentsOf = /^\/~api\/issues\/(\d+)\/comments$/.exec(path);
		if (commentsOf && method === "GET")
			return reply(res, 200, comments[Number(commentsOf[1])] ?? []);

		const attachment = /^\/~api\/issues\/(\d+)\/attachments\/(.+)$/.exec(path);
		if (attachment && method === "POST") {
			if (missing.has("attachments")) return reply(res, 404, { error: "Not Found" });
			const issueId = Number(attachment[1]);
			const name = decodeURIComponent(attachment[2]);
			uploads.push({
				issueId,
				name,
				contentType: record.contentType,
				bytes: record.bodyBytes,
			});
			const finalName = uploadedNameOverride ?? name;
			return replyText(
				res,
				200,
				`/~downloads/projects/${PROJECT_ID}/attachments/uuid-${issueId}/${finalName}`
			);
		}

		const estimate = /^\/~api\/issues\/(\d+)\/own-estimated-time$/.exec(path);
		if (estimate && method === "POST") {
			if (missing.has("estimate")) return reply(res, 404, { error: "Not Found" });
			estimatePosts.push({ issueId: Number(estimate[1]), raw: record.bodyText });
			if (estimateStatus !== undefined)
				return replyText(
					res,
					estimateStatus,
					estimateStatus === 406
						? "An active subscription is required for this feature"
						: "Forbidden"
				);
			return replyEmpty(res);
		}

		const iterPost = /^\/~api\/issues\/(\d+)\/iterations$/.exec(path);
		if (iterPost && method === "POST") {
			if (missing.has("iterations")) return reply(res, 404, { error: "Not Found" });
			const issueId = Number(iterPost[1]);
			let parsed: unknown = null;
			try {
				parsed = JSON.parse(record.bodyText);
			} catch {
				parsed = record.bodyText;
			}
			iterationsPosts.push({ issueId, body: parsed });
			if (iterationsStatus !== undefined)
				return replyText(
					res,
					iterationsStatus,
					"Iteration is not defined in project hierarchy of the issue"
				);
			issueIterations[issueId] = Array.isArray(parsed) ? (parsed as number[]) : [];
			return replyEmpty(res);
		}

		if (path === "/~api/issue-works" && method === "POST") {
			if (missing.has("works")) return reply(res, 404, { error: "Not Found" });
			let parsed: Record<string, unknown> = {};
			try {
				parsed = JSON.parse(record.bodyText) as Record<string, unknown>;
			} catch {
				parsed = {};
			}
			workPosts.push(parsed);
			if (workStatus !== undefined)
				return replyText(
					res,
					workStatus,
					workStatusMessage ??
						(workStatus === 406 ? "This feature requires an active subscription" : "Forbidden")
				);
			const id = 9000 + workPosts.length;
			const issueId = Number(parsed.issueId ?? 0);
			works[issueId] = [
				...(works[issueId] ?? []),
				{
					id,
					issueId,
					userId: Number(parsed.userId ?? 1),
					minutes: Number(parsed.minutes ?? 0),
					note: parsed.note ?? null,
					date: "2026-10-26T00:00:00Z",
				},
			];
			return reply(res, 200, id);
		}

		if (path === "/~api/tod/get-valid-issue-fields") {
			if (missing.has("tod")) return reply(res, 404, { error: "Not Found" });
			return reply(res, 200, validIssueFields);
		}
		if (path === "/~api/tod/get-valid-issue-links") {
			if (missing.has("tod")) return reply(res, 404, { error: "Not Found" });
			return reply(res, 200, validIssueLinks);
		}
		if (path === "/~api/tod/get-issue-query-description") {
			if (missing.has("tod")) return reply(res, 404, { error: "Not Found" });
			return replyText(res, 200, queryDescription);
		}
		if (path === "/~api/tod/get-commit-message-requirement") {
			if (missing.has("tod")) return reply(res, 404, { error: "Not Found" });
			if (commitRequirement === null) {
				res.writeHead(200, { "content-type": "application/json" });
				return res.end("");
			}
			return replyText(res, 200, commitRequirement);
		}
		if (path === "/~api/settings/issue") {
			if (missing.has("settings")) return reply(res, 404, { error: "Not Found" });
			if (settingsStatus !== undefined)
				return replyText(
					res,
					settingsStatus,
					settingsStatus === 403 ? "Not authorized" : "Server Error"
				);
			return reply(res, 200, {
				stateSpecs: stateSpecs.map((name) => ({ name })),
				fieldSpecs,
				timeTrackingSetting,
			});
		}

		const changesOf = /^\/~api\/issues\/(\d+)\/changes$/.exec(path);
		if (changesOf && method === "GET") {
			if (missing.has("changes")) return reply(res, 404, { error: "Not Found" });
			return reply(res, 200, changes[Number(changesOf[1])] ?? []);
		}
		const worksOf = /^\/~api\/issues\/(\d+)\/works$/.exec(path);
		if (worksOf && method === "GET") {
			if (missing.has("works")) return reply(res, 404, { error: "Not Found" });
			return reply(res, 200, works[Number(worksOf[1])] ?? []);
		}
		const iterationsOf = /^\/~api\/issues\/(\d+)\/iterations$/.exec(path);
		if (iterationsOf && method === "GET") {
			if (missing.has("iterations")) return reply(res, 404, { error: "Not Found" });
			const ids = issueIterations[Number(iterationsOf[1])] ?? [];
			return reply(
				res,
				200,
				iterations.filter((it) => ids.includes(it.id))
			);
		}

		const iterationOne = /^\/~api\/iterations\/(\d+)$/.exec(path);
		if (iterationOne && method === "GET") {
			const hit = iterations.find((it) => it.id === Number(iterationOne[1]));
			if (!hit) return reply(res, 404, {});
			return reply(res, 200, hit);
		}

		const sub = /^\/~api\/issues\/(\d+)\/fields$/.exec(path);
		if (sub && method === "GET") {
			const hit = issues.find((i) => i.id === Number(sub[1]));
			if (!hit) return reply(res, 404, {});
			return reply(res, 200, {});
		}

		const one = /^\/~api\/issues\/(\d+)$/.exec(path);
		if (one && method === "GET") {
			const hit = issues.find((i) => i.id === Number(one[1]));
			if (!hit) return reply(res, 404, {});
			return reply(res, 200, wireOf(hit));
		}

		return reply(res, 404, { error: "Not Found" });
	};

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
		requests,
		uploads,
		downloads,
		iterationsPosts,
		estimatePosts,
		workPosts,
		setUploadedName(name: string) {
			uploadedNameOverride = name;
		},
		issueIterationsOf: (id) => issueIterations[id] ?? [],
		reset() {
			requests.length = 0;
			uploads.length = 0;
			downloads.length = 0;
			iterationsPosts.length = 0;
			estimatePosts.length = 0;
			workPosts.length = 0;
		},
		stop: async () => {
			closeBusinessClient(cli);
			await stopServer(server);
		},
	};
}
