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

/** 一条 fixture 工单：wire 形状 + 分组字段（描述/计数/评论由测试按需覆盖）。 */
export interface FakeIssue extends EvalIssue {
	description?: string;
	/** 额外的 wire 字段（uuid / numberScopeId 等，用于「不得泄漏」断言的负控）。 */
	extra?: Record<string, unknown>;
	/** 覆盖默认 reaction 计数（默认全部为 0）。 */
	counts?: Record<string, number>;
	comments?: { id: number; userId?: number; date?: string; content: string }[];
	/** 工单自定义字段的实际值（`GET /issues/{id}/fields` 的真相源，pi-onedev#61）。 */
	fieldValues?: Record<string, unknown>;
}

/** 字段规格（模拟 `/settings/issue.fieldSpecs` 的判定面，pi-onedev#61）。 */
interface FakeFieldSpec {
	/** 可用枚举值；空/未给 = 不错枚举校验。 */
	choices?: string[];
	/** 与 `ChoiceField.allowEmpty` 同义：`false` 时写空值 ⇒ 400。默认 true。 */
	allowEmpty?: boolean;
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
	 * `POST /issues` 的失败注入（pi-onedev#218）：标题**包含**任一片段 ⇒ 500。
	 * 用来让「批量派生只失败一条」成为服务端事实，而不是靠实现返回值自嗨。
	 */
	failCreateForTitles?: readonly string[];
	/**
	 * 模拟工作流 `promptFields` 强约束：body.fields 未给这些字段之一 ⇒ 400
	 * `Field "<name>" is required for this transition`（#69 的判据形态）。
	 */
	requireTransitionFields?: string[];
	/** 模拟"服务端回了 200 但密级没变"（#66 的写后回读校验判据）。 */
	ignoreConfidential?: boolean;
	/**
	 * 模拟"实例自动流转抢方向盘"（pi-onedev#156 轴 T7）：state-transitions 回了 200，但票的状态
	 * 落在**另一个**值上（推分支 → In Progress、开 PR → In Review）。回读校验拿这个值报警。
	 */
	autoTransitionTo?: string;
	/**
	 * 模拟 links 端点不可用（500）：pi-onedev#156 轴 T10 的**降级**面——子票探测失败时
	 * 既不告警也不失败（提示不是守卫，流转照常返回）。
	 */
	failLinks?: boolean;
	/**
	 * 模拟“父票引用解析不可用”（`GET /issues/{id}` 对该 id 回 500）：pi-onedev#156 评论 6117
	 * 之后的 T11 降级面——解析失败 ⇒ 文案退回 `internal id` 形态并声明降级，**流转照常成功**。
	 */
	failIssueGetIds?: number[];
	/**
	 * 模拟“wire 里没有可用编号”（权限裁剪 / 字段缺失）：该 id 的 `number` 从载荷里去掉，
	 * 引用必须退回 `internal id`，**不得**产出 `#undefined` / `#null` / `#NaN`。
	 */
	omitIssueNumberIds?: number[];
	/**
	 * 同上但载荷里是 **`number: null`**（服务端权限裁剪的真实形态，与“字段缺失”分属两条分支）：
	 * 闸门只能认「正整数」，`null` 不得漏成引用 `#null`。
	 */
	nullIssueNumberIds?: number[];
	/**
	 * 字段池（pi-onedev#61）：未登记的字段名 ⇒ 406 `Undefined field: <name>`；
	 * `choices` 命不中 ⇒ 400 JSON 字符串 `Invalid choice values: [...]`；
	 * `allowEmpty=false` 且写空 ⇒ 400 明文 `Invalid fields: <name> (value must not be empty, …)`。
	 * 三种形态逐字对齐服务端实测输出（`FieldUtils` + `ChoiceInput` + 三个 ExceptionHandler）。
	 */
	fieldSpecs?: Record<string, FakeFieldSpec>;
	/** 模拟"服务端回了 200 但字段值没变"（#61 的写后回读校验判据）。 */
	ignoreFieldWrites?: boolean;
	/** `/tod/get-valid-issue-fields` 的回吐（不给 ⇒ 404，字段自省走降级路径）。 */
	validIssueFields?: Record<string, unknown> | null;
	/** `/settings/issue` 的 `fieldSpecs`（不给 ⇒ 404，模拟非管理员拿不到结构化枚举）。 */
	issueSettingSpecs?: unknown[] | null;
}

export interface FakeIssueServer {
	base: string;
	/** 真实 UDS 客户端（业务夹具；daemon 由 business-runtime-fixture 复用）。 */
	cli: OneDevClientContract;
	requests: FakeIssueRequest[];
	issues: FakeIssue[];
	links: EvalLink[];
	/** POST /issues 收到的请求体（create）。 */
	creates: Record<string, unknown>[];
	/** POST /issues/{id}/confidential 收到的原始请求体。 */
	confidentialPosts: { id: number; body: string }[];
	/** POST /issues/{id}/state-transitions 收到的 JSON 体。 */
	transitions: { id: number; body: Record<string, unknown> }[];
	/** POST /issues/{id}/fields 收到的 JSON 体（pi-onedev#61）。 */
	fieldPosts: { id: number; body: Record<string, unknown> }[];
	/** 某工单当前的自定义字段值（回读真相源）。 */
	fieldValuesOf(id: number): Record<string, unknown>;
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
	const fieldPosts: { id: number; body: Record<string, unknown> }[] = [];
	const confidential = new Map<number, boolean>();
	let transitionFailure = opts.transitionFailure ?? null;
	const requiredFields = opts.requireTransitionFields ?? [];
	const ignoreConfidential = opts.ignoreConfidential === true;
	const fieldSpecs = opts.fieldSpecs ?? {};
	const ignoreFieldWrites = opts.ignoreFieldWrites === true;

	/** fixture 的工单字段值真相源（`GET /issues/{id}/fields` 读它）。 */
	const fieldValuesOf = (id: number): Record<string, unknown> => {
		const hit = issues.find((i) => i.id === id);
		return { Assignees: [], ...(hit?.fieldValues ?? {}) };
	};

	/**
	 * 字段写入校验：三形态逐字对齐服务端实测输出（见 `FakeIssueServerOptions.fieldSpecs`）。
	 * 返回 null = 通过。
	 */
	const fieldRejection = (
		fields: Record<string, unknown>
	): { status: number; body: string; json?: boolean } | null => {
		const badValues: string[] = [];
		for (const [name, raw] of Object.entries(fields)) {
			const spec = fieldSpecs[name];
			if (!spec) return { status: 406, body: `Undefined field: ${name}` };
			const values = Array.isArray(raw) ? raw.map((v) => String(v)) : [String(raw)];
			if (values.length === 0 && spec.allowEmpty === false) {
				const choices = (spec.choices ?? []).join(", ");
				return {
					status: 400,
					body: `Invalid fields: ${name} (value must not be empty, and should take one or more of: ${choices})`,
				};
			}
			const choices = spec.choices ?? [];
			if (choices.length > 0) badValues.push(...values.filter((v) => !choices.includes(v)));
		}
		if (badValues.length > 0) {
			// 服务端对这形态回的是 **JSON 字符串体** `"Invalid choice values: [x]"`，且不含字段名。
			return { status: 400, body: `Invalid choice values: [${badValues.join(", ")}]`, json: true };
		}
		return null;
	};

	/** 写字段失败统一回包（文件上方两处调用共用一份形态）。 */
	const rejectFields = (
		res: http.ServerResponse,
		reject: { status: number; body: string; json?: boolean }
	) =>
		reject.json
			? reply(res, reject.status, reject.body)
			: replyText(res, reject.status, reject.body);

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
		...(opts.omitIssueNumberIds?.includes(i.id) ? {} : { number: i.number }),
		...(opts.nullIssueNumberIds?.includes(i.id) ? { number: null } : {}),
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

		// pi-onedev#214：五面拆出后，传输矩阵的薄探针需要 pull / build / attach 三族的最小端点。
		// 只回"合法空集 / 合法下载 URL"，不做业务语义（字节级判据在 act-attachment-audit.test.ts）。
		if (path === "/~api/pulls" && req.method === "GET") return reply(res, 200, []);
		if (path === "/~api/builds" && req.method === "GET") return reply(res, 200, []);
		const attachmentUpload = /^\/~api\/issues\/(\d+)\/attachments\/(.+)$/.exec(path);
		if (attachmentUpload && req.method === "POST") {
			const issueId = Number(attachmentUpload[1]);
			const name = decodeURIComponent(attachmentUpload[2]);
			const projectId = projectIds[paths[0] ?? ""] ?? 1;
			readBody(req, () => {
				replyText(
					res,
					200,
					`/~downloads/projects/${String(projectId)}/attachments/uuid-${String(issueId)}/${name}`
				);
			});
			return;
		}

		const setting = /^\/~api\/projects\/(\d+)\/setting$/.exec(path);
		if (setting && req.method === "GET") {
			return reply(res, 200, {
				branchProtections: [{ enabled: true, branches: "main", jobNames: [] }],
			});
		}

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
				// pi-onedev#218：定向让某条子票建单失败（部分失败路径的服务端事实）。
				if (opts.failCreateForTitles?.some((frag) => String(body.title ?? "").includes(frag)))
					return reply(res, 500, { error: "create boom" });
				// #61：建单体的 fields 同样先校验；非法 ⇒ **一张票都不建**（与 FieldUtils 调用顺序同构）。
				const givenFields = body.fields;
				if (givenFields !== undefined && givenFields !== null) {
					const reject = fieldRejection(givenFields as Record<string, unknown>);
					if (reject) return rejectFields(res, reject);
				}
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
					...(givenFields !== undefined && givenFields !== null
						? { fieldValues: givenFields as Record<string, unknown> }
						: {}),
				};
				issues.push(created);
				if (body.confidential === true) confidential.set(id, true);
				reply(res, 200, id);
			});
			return;
		}

		// #61：自定义字段写入（**整体替换**；不碰 title/description）。
		const fieldsEndpoint = /^\/~api\/issues\/(\d+)\/fields$/.exec(path);
		if (fieldsEndpoint && req.method === "POST") {
			const id = Number(fieldsEndpoint[1]);
			readBody(req, (b) => {
				record.body = b;
				const body = JSON.parse(b) as Record<string, unknown>;
				fieldPosts.push({ id, body });
				const reject = fieldRejection(body);
				if (reject) return rejectFields(res, reject);
				const hit = issues.find((i) => i.id === id);
				if (hit && !ignoreFieldWrites) hit.fieldValues = { ...(hit.fieldValues ?? {}), ...body };
				res.writeHead(200, { "content-type": "application/json" });
				res.end("");
			});
			return;
		}

		// #61：字段自省的两个端点（供错误信封"列可选值"；不给就 404，模拟降级）。
		if (path === "/~api/tod/get-valid-issue-fields" && req.method === "GET") {
			if (!opts.validIssueFields) return reply(res, 404, {});
			return reply(res, 200, opts.validIssueFields);
		}
		if (path === "/~api/settings/issue" && req.method === "GET") {
			if (!opts.issueSettingSpecs) return reply(res, 403, {});
			return reply(res, 200, { fieldSpecs: opts.issueSettingSpecs });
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
				// #156：autoTransitionTo 在“服务端已接受”之后**改写**状态（自动流转抢方向盘）。
				if (hit) hit.state = opts.autoTransitionTo ?? String(body.state ?? hit.state);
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

		// pi-onedev#218：`POST /issue-links` 真落库（与 fake-links-server 同形的写端点），
		// 否则「子票真的挂成 Spec 1」只能断言在实现自己的返回值上。
		if (path === "/~api/issue-links" && req.method === "POST") {
			readBody(req, (b) => {
				record.body = b;
				const body = JSON.parse(b) as {
					sourceId?: number;
					targetId?: number;
					specId?: number;
				};
				const id = Math.max(0, ...links.map((l) => l.id)) + 1;
				links.push({
					id,
					sourceId: Number(body.sourceId),
					targetId: Number(body.targetId),
					specId: Number(body.specId ?? 1),
				});
				reply(res, 200, id);
			});
			return;
		}

		const sub = /^\/~api\/issues\/(\d+)\/(fields|comments|links)$/.exec(path);
		if (sub && req.method === "GET") {
			const id = Number(sub[1]);
			const hit = issues.find((i) => i.id === id);
			if (!hit) return reply(res, 404, {});
			if (sub[2] === "links" && opts.failLinks) return reply(res, 500, { error: "links boom" });
			if (sub[2] === "fields") return reply(res, 200, fieldValuesOf(id));
			if (sub[2] === "comments") return reply(res, 200, hit.comments ?? []);
			return reply(
				res,
				200,
				links.filter((l) => l.sourceId === id || l.targetId === id)
			);
		}

		const one = /^\/~api\/issues\/(\d+)$/.exec(path);
		if (one && req.method === "GET") {
			if (opts.failIssueGetIds?.includes(Number(one[1])))
				return reply(res, 500, { error: "issue boom" });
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
		requests,
		issues,
		links,
		creates,
		confidentialPosts,
		transitions,
		fieldPosts,
		fieldValuesOf,
		confidentialOf: (id) => confidential.get(id) ?? false,
		setTransitionFailure(next) {
			transitionFailure = next;
		},
		reset() {
			requests.length = 0;
			creates.length = 0;
			confidentialPosts.length = 0;
			transitions.length = 0;
			fieldPosts.length = 0;
		},
		stop: async () => {
			closeBusinessClient(cli);
			await stopServer(server);
		},
	};
}
