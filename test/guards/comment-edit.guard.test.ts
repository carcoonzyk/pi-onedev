/**
 * 守卫：`onedev_comment action=edit` 的**就地编辑 + 策略层不可篡改**（pi-onedev#98）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫（#88 实测已把服务端判词钉死）
 * ---------------------------------------------------------------------------
 * 编辑通道存在，但走的是 `POST /issue-comments/{id}`（PATCH/PUT 实测 405），
 * body 是**裸 content 字符串**，且服务端**零审计**：
 *   - `GET /issues/{id}/changes` 对编辑 **0 痕迹**；
 *   - 旧文只落内部 `IssueCommentRevision` 表，`/revisions`、`/history` 实测 404。
 * ⇒「账本不可篡改」在服务端**不成立**，只能由本插件策略层保证：
 *   **就地改 + 同事务追加一条 append-only 更正评论**（P1）。
 *
 * 所以本守卫的判据**不能**退化成「回读 content 相等」——那只是 P1 的一半。
 * 另一半是把「编辑留下了唯一一条可追溯痕迹」钉成**精确计数**（恰好 1 条），
 * 且这条痕迹必须同时含旧文摘要与新文摘要。
 *
 * 验收轴（对工单 #98，逐条对应）：
 *   1. 编辑后回读 `content` **精确字符串相等**（`toBe`，不是 contains）
 *   2. 引号坑反证：带引号的正文原样落库，**不得**被再包一层引号（线上体逐字比对）
 *   3. P1：一次编辑产生**恰好 1 条**追加评论，且同时含旧文摘要与新文摘要
 *   4. 改他人评论 ⇒ AUTH 报错，目标 content **逐字未变**，且**零写入**（无编辑、无追加）
 *   5. 不存在的 commentId ⇒ NOT_FOUND，该 issue 评论总数**不变**
 *
 * 全部断言**穿过注册面**（真 import `dist/index.js`、真调默认导出、真收 `registerTool`、
 * 真 `execute`），经真实 `OneDevClient` 打本地 mock HTTP —— 不做源码文本 grep。
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import { describe, expect, it } from "vitest";

import {
	type ToolSurfaceSnapshot,
	collectToolSurface,
	diffToolSurfaceSnapshot,
	parseGoldenSnapshot,
} from "../support/tool-surface-snapshot.js";

const golden = parseGoldenSnapshot(
	readFileSync(new URL("../support/tool-surface-golden.json", import.meta.url), "utf8"),
	"test/support/tool-surface-golden.json"
);

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

// ---------------------------------------------------------------------------
// 注册面夹具：真调默认导出、真收 registerTool
// ---------------------------------------------------------------------------

interface ToolDef {
	name: string;
	description?: string;
	parameters?: {
		properties?: Record<string, unknown> & {
			action?: { anyOf?: { const?: string }[] };
		};
		required?: string[];
	};
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ type: string; text: string }] }>;
}

function loadCommentTool(): ToolDef {
	const defs: ToolDef[] = [];
	(register as (api: unknown) => void)({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	});
	const def = defs.find((d) => d.name === "onedev_comment");
	if (!def) throw new Error("onedev_comment not registered");
	return def;
}

// ---------------------------------------------------------------------------
// mock OneDev：评论表是唯一真相源
//   GET  /issue-comments/{id}   → 单条（404 = 不存在）
//   POST /issue-comments/{id}   → body = **裸 content 字符串**（#88 实测）
//   POST /issue-comments        → JSON {issueId,userId,content}
// ---------------------------------------------------------------------------

const ISSUE_ID = 42;
const NUMBER = 12;
const PROJECT_ID = 7;
const ME = 1;
const OTHER = 2;

interface CommentRec {
	id: number;
	userId: number;
	date: string;
	content: string;
	revisionCount: number;
	issueId: number;
}

interface MockHandle {
	base: string;
	stop: () => Promise<void>;
	comments: () => CommentRec[];
	/** 单条编辑的原始线上体（逐字，未经任何解包）。 */
	editBodies: () => { id: number; body: string; contentType: string }[];
	/** 新建评论的 JSON 体（更正评论走这条）。 */
	createBodies: () => { issueId: number; userId: number; content: string }[];
}

const replyJson = (res: http.ServerResponse, code: number, body: unknown) => {
	res.writeHead(code, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

function readBody(req: http.IncomingMessage, cb: (b: string) => void): void {
	let body = "";
	req.on("data", (c: Buffer) => {
		body += c.toString();
	});
	req.on("end", () => cb(body));
}

async function startMock(seed: CommentRec[]): Promise<MockHandle> {
	const comments = seed.map((c) => ({ ...c }));
	const editBodies: { id: number; body: string; contentType: string }[] = [];
	const createBodies: { issueId: number; userId: number; content: string }[] = [];
	let nextId = 900;

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		if (!req.headers.authorization) return replyJson(res, 401, { error: "unauthorized" });
		if (url.pathname === "/~api/users/me") return replyJson(res, 200, { id: ME, name: "alice" });
		if (url.pathname === "/~api/projects" && req.method === "GET")
			return replyJson(res, 200, [{ id: PROJECT_ID, path: "demo/proj", name: "proj" }]);
		if (url.pathname === `/~api/projects/${PROJECT_ID}`)
			return replyJson(res, 200, { id: PROJECT_ID, path: "demo/proj", name: "proj" });
		if (url.pathname === "/~api/issues" && req.method === "GET")
			return replyJson(res, 200, [
				{ id: ISSUE_ID, number: NUMBER, title: "mock issue", state: "Open", projectId: PROJECT_ID },
			]);
		if (url.pathname === `/~api/issues/${ISSUE_ID}/comments` && req.method === "GET")
			return replyJson(res, 200, comments);

		const single = /^\/~api\/issue-comments\/(\d+)$/.exec(url.pathname);
		if (single) {
			const id = Number(single[1]);
			const rec = comments.find((c) => c.id === id);
			if (req.method === "GET") {
				if (!rec) return replyJson(res, 404, { error: "comment not found" });
				return replyJson(res, 200, rec);
			}
			if (req.method === "POST") {
				if (!rec) return replyJson(res, 404, { error: "comment not found" });
				readBody(req, (b) => {
					editBodies.push({
						id,
						body: b,
						contentType: String(req.headers["content-type"] ?? ""),
					});
					// #88：服务端把 body **原样**当正文落库（不再解一层 JSON）。
					rec.content = b;
					rec.revisionCount += 1;
					res.writeHead(200, { "content-type": "text/plain" });
					res.end("");
				});
				return;
			}
		}
		if (url.pathname === "/~api/issue-comments" && req.method === "POST") {
			readBody(req, (b) => {
				const parsed = JSON.parse(b) as { issueId: number; userId: number; content: string };
				createBodies.push(parsed);
				const created: CommentRec = {
					id: nextId,
					userId: parsed.userId,
					date: "2026-10-26T00:00:00.000+00:00",
					content: parsed.content,
					revisionCount: 0,
					issueId: parsed.issueId,
				};
				nextId += 1;
				comments.push(created);
				replyJson(res, 200, created.id);
			});
			return;
		}
		return replyJson(res, 404, { error: "not found" });
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (addr === null || typeof addr === "string") throw new Error("mock not ready");
	return {
		base: `http://127.0.0.1:${addr.port}`,
		stop: () =>
			new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
		comments: () => comments,
		editBodies: () => editBodies,
		createBodies: () => createBodies,
	};
}

async function withMock<T>(
	seed: CommentRec[],
	fn: (tool: ToolDef, mock: MockHandle) => Promise<T>
): Promise<T> {
	const mock = await startMock(seed);
	const savedServer = process.env.PI_ONEDEV_SERVER;
	const savedToken = process.env.PI_ONEDEV_TOKEN;
	process.env.PI_ONEDEV_SERVER = mock.base;
	process.env.PI_ONEDEV_TOKEN = "guard-token-0123456789";
	try {
		return await fn(loadCommentTool(), mock);
	} finally {
		await mock.stop();
		if (savedServer === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
		else process.env.PI_ONEDEV_SERVER = savedServer;
		if (savedToken === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
		else process.env.PI_ONEDEV_TOKEN = savedToken;
	}
}

function parseText(res: { content: [{ text: string }] }): Record<string, unknown> {
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

function seedOne(content: string, id = 501, userId = ME): CommentRec[] {
	return [
		{
			id,
			userId,
			date: "2026-10-20T00:00:00.000+00:00",
			content,
			revisionCount: 0,
			issueId: ISSUE_ID,
		},
	];
}

/** 旧/新文摘要哨兵：互不包含，才能证明更正评论**同时**引用了两侧。 */
const OLD_SENTINEL = "OLD-SENTINEL-8827";
const NEW_SENTINEL = "NEW-SENTINEL-9914";

// ---------------------------------------------------------------------------
// 轴 1 + 轴 2：就地编辑真的落库，且正文原样（引号不被再包一层）
// ---------------------------------------------------------------------------

describe("guard: onedev_comment action=edit 就地编辑（pi-onedev#98）", () => {
	it("轴1 · 编辑后回读 content 与新内容**精确字符串相等**（toBe）", async () => {
		const OLD = `${OLD_SENTINEL} 旧文原句。`;
		const NEW = `${NEW_SENTINEL} 新文原句。`;
		await withMock(seedOne(OLD), async (tool, mock) => {
			const payload = parseText(
				await tool.execute("e1", {
					action: "edit",
					ref: "demo/proj#12",
					commentId: 501,
					content: NEW,
				})
			);
			expect(payload.status, JSON.stringify(payload)).toBeUndefined();
			// 服务端真相源逐字相等
			expect(mock.comments().find((c) => c.id === 501)?.content).toBe(NEW);
			// 穿过工具面回读（list 走 GET /issues/{id}/comments）也要逐字相等
			const listed = parseText(await tool.execute("e1b", { action: "list", ref: "demo/proj#12" }));
			const rows = listed.comments as { id: number; content: string }[];
			expect(rows.filter((r) => r.id === 501).map((r) => r.content)).toEqual([NEW]);
		});
	});

	it("轴2 · 带引号的正文原样落库：线上体逐字等于入参，**不得**被再包一层引号", async () => {
		const OLD = `${OLD_SENTINEL} 旧文。`;
		const QUOTED = `他说"这是错的"，要改成"那个"。`;
		await withMock(seedOne(OLD), async (tool, mock) => {
			await tool.execute("e2", {
				action: "edit",
				ref: "demo/proj#12",
				commentId: 501,
				content: QUOTED,
			});
			const sent = mock.editBodies();
			expect(sent).toHaveLength(1);
			// 线上体 == 入参（不是 JSON 字符串字面量）
			expect(sent[0].body).toBe(QUOTED);
			expect(sent[0].body).not.toBe(JSON.stringify(QUOTED));
			// #88 的接线坑：类级 @Consumes(application/json)，text/plain → 415
			expect(sent[0].contentType).toContain("application/json");
			// 回读不得出现「引号被写进正文」的形态
			const stored = mock.comments().find((c) => c.id === 501)?.content;
			expect(stored).toBe(QUOTED);
			expect(stored?.startsWith('"')).toBe(false);
			expect(stored?.endsWith('"')).toBe(false);
		});
	});

	it("轴2·负控 · 以引号开头的正文同样只保留**一层**引号（双引号包裹即红）", async () => {
		const QUOTE_LEAD = `"引号开头" 的一句原话`;
		await withMock(seedOne(`${OLD_SENTINEL} 旧文。`), async (tool, mock) => {
			await tool.execute("e2b", {
				action: "edit",
				ref: "demo/proj#12",
				commentId: 501,
				content: QUOTE_LEAD,
			});
			expect(mock.editBodies()[0].body).toBe(QUOTE_LEAD);
			expect(mock.comments()[0].content).toBe(QUOTE_LEAD);
			expect(mock.comments()[0].content.startsWith('""')).toBe(false);
		});
	});

	// -----------------------------------------------------------------------
	// 轴 3：P1 —— 一次编辑**恰好**产生 1 条 append-only 更正评论
	// -----------------------------------------------------------------------

	it("轴3 · 一次编辑产生**恰好 1 条**追加评论，且同时含旧文摘要与新文摘要", async () => {
		const OLD = `${OLD_SENTINEL} 旧文原句。`;
		const NEW = `${NEW_SENTINEL} 新文原句。`;
		await withMock(seedOne(OLD), async (tool, mock) => {
			const before = mock.comments().length;
			const payload = parseText(
				await tool.execute("e3", {
					action: "edit",
					ref: "demo/proj#12",
					commentId: 501,
					content: NEW,
					note: "修正结论中的错误引用",
				})
			);
			const after = mock.comments().length;
			// 精确计数：编辑本身不新建评论，更正评论**恰好一条**
			expect(after - before).toBe(1);
			expect(mock.createBodies()).toHaveLength(1);

			const correction = mock.createBodies()[0];
			expect(correction.issueId).toBe(ISSUE_ID);
			expect(correction.content).toContain(OLD_SENTINEL);
			expect(correction.content).toContain(NEW_SENTINEL);
			expect(correction.content).toContain("修正结论中的错误引用");
			// 更正评论是账本条目，不是被改评论的副本
			expect(correction.content).not.toBe(NEW);
			// 工具层把更正评论 id 回报给调用方（可追溯锚点）
			expect(typeof payload.correctionId).toBe("number");
			expect(payload.correctionId).toBe(mock.comments().at(-1)?.id);
			expect(payload.id).toBe(501);
		});
	});

	it("轴3·负控 · 正文未变（no-op）⇒ 报错且**零写入**（不产生假更正）", async () => {
		const OLD = `${OLD_SENTINEL} 旧文原句。`;
		await withMock(seedOne(OLD), async (tool, mock) => {
			const payload = parseText(
				await tool.execute("e4", {
					action: "edit",
					ref: "demo/proj#12",
					commentId: 501,
					content: OLD,
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(mock.editBodies()).toHaveLength(0);
			expect(mock.createBodies()).toHaveLength(0);
			expect(mock.comments()).toHaveLength(1);
		});
	});

	// -----------------------------------------------------------------------
	// 轴 4：改他人评论 ⇒ 报错 + 目标逐字未变 + 零写入
	// -----------------------------------------------------------------------

	it("轴4 · 改他人评论 ⇒ AUTH 报错，目标 content 逐字未变，且零写入", async () => {
		const FOREIGN = `${OLD_SENTINEL} 别人的裁决，不许动。`;
		await withMock(seedOne(FOREIGN, 502, OTHER), async (tool, mock) => {
			const payload = parseText(
				await tool.execute("e5", {
					action: "edit",
					ref: "demo/proj#12",
					commentId: 502,
					content: `${NEW_SENTINEL} 篡改尝试。`,
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("AUTH");
			expect(String(payload.message)).toContain("502");
			// 逐字未变（不是 contains 反向）
			expect(mock.comments()[0].content).toBe(FOREIGN);
			// 零写入：既没发编辑，也没追加更正
			expect(mock.editBodies()).toHaveLength(0);
			expect(mock.createBodies()).toHaveLength(0);
		});
	});

	// -----------------------------------------------------------------------
	// 轴 5：不存在的 commentId ⇒ 报错且零写入
	// -----------------------------------------------------------------------

	it("轴5 · 不存在的 commentId ⇒ NOT_FOUND，该 issue 评论总数不变", async () => {
		const OLD = `${OLD_SENTINEL} 旧文原句。`;
		await withMock(seedOne(OLD), async (tool, mock) => {
			const payload = parseText(
				await tool.execute("e6", {
					action: "edit",
					ref: "demo/proj#12",
					commentId: 987654,
					content: `${NEW_SENTINEL} 幽灵编辑。`,
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("NOT_FOUND");
			expect(String(payload.message)).toContain("987654");
			expect(mock.comments()).toHaveLength(1);
			expect(mock.comments()[0].content).toBe(OLD);
			expect(mock.editBodies()).toHaveLength(0);
			expect(mock.createBodies()).toHaveLength(0);
		});
	});
});

// ---------------------------------------------------------------------------
// 结构性反证：能力必须**可达**（golden 注册面覆盖 tools[1] 的 edit 参数面）
// ---------------------------------------------------------------------------

describe("guard: edit 的可达性负控（pi-onedev#98）", () => {
	it("从真实注册面删掉 commentId / content ⇒ golden 差异**点名** tools[1] 对应路径", async () => {
		const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
		expect(actual.tools[1].name).toBe("onedev_comment");
		const props = actual.tools[1].parameters.properties as Record<string, unknown>;
		for (const key of ["commentId", "content", "note"]) {
			expect(Object.hasOwn(props, key), `onedev_comment 缺参数 ${key}（edit 不可达）`).toBe(true);
		}
		// action 枚举必须真的含 edit（否则 ops 能力存在但工具面拿不到）
		const action = props.action as { anyOf?: { const?: string }[] };
		expect((action.anyOf ?? []).map((b) => b.const)).toContain("edit");

		const stripped: ToolSurfaceSnapshot = structuredClone(actual);
		Reflect.deleteProperty(
			(stripped.tools[1].parameters.properties as Record<string, unknown>) ?? {},
			"commentId"
		);
		const diff = diffToolSurfaceSnapshot(stripped, golden);
		expect(
			diff.some((d) => d.startsWith("tools[1].parameters.properties.commentId")),
			`差异未点名 tools[1].parameters.properties.commentId（实际：${JSON.stringify(diff)}）`
		).toBe(true);
	});
});
