/**
 * 守卫：`onedev_comment action=edit` 的**就地编辑 + 策略层不可篡改 + 锚点外科编辑**
 * （pi-onedev#98 / #193；决议 #188 comment 12280）。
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
 * ---------------------------------------------------------------------------
 * #193 追加的轴（锚点编辑）
 * ---------------------------------------------------------------------------
 * 服务端的写单元是「一次 POST、body 是一整篇新正文」⇒ 批内部分应用在结构上不可能，
 * 真正会部分应用的只有 **edit POST + 更正评论 POST 这一对**。于是本守卫钉住：
 *   - 批内任何一条打偏 ⇒ **零写入** 且正文逐字节等于快照（applied:"no"）；
 *   - 非增量匹配（同一份原文）、重叠区间拒绝、重叠出现=歧义；
 *   - 行尾空白是**唯一**放宽项（matchedBy 可见），弯引号/全角标点**明确不命中**；
 *   - `revisionCount` 三用：初读 → POST 前重读守卫 → 写后 +1 效果证明（applied:"unknown"）；
 *   - 100,000 字符预检（服务端 `EntityComment.MAX_CONTENT_LEN` + `setContent` 静默 abbreviate）。
 *
 * 全部断言**穿过注册面**（真 import `dist/index.js`、真调默认导出、真收 `registerTool`、
 * 真 `execute`），经真实 `OneDevClient`（生产入口 makeClient ⇒ 真 UDS daemon）打本地 mock
 * HTTP —— 不做源码文本 grep。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { describe, expect, it } from "vitest";
import { installBusinessEnv } from "../support/business-runtime-fixture.js";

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
	) => Promise<{ content: [{ type: string; text: string }]; details?: unknown }>;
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
//
// 服务端语义（一手：IssueCommentResource.updateComment / EntityComment.setContent）：
// 内容相同 ⇒ 什么都不做；不同 ⇒ revisionCount + 1。夹具必须复刻这一条，否则
// 「效果证明」那条轴无鉴别力。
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

interface MockOptions {
	/** 第 n 次读取单条评论**之后**把 revisionCount +1 并改写正文（模拟并发写）。 */
	concurrentAfterReads?: number;
	/** 编辑 POST 的 revisionCount 增量（默认 1；0 = 服务端「200 但没变」）。 */
	revisionDelta?: number;
}

interface MockHandle {
	base: string;
	stop: () => Promise<void>;
	comments: () => CommentRec[];
	/** 单条编辑的原始线上体（逐字，未经任何解包）。 */
	editBodies: () => { id: number; body: string; contentType: string }[];
	/** 新建评论的 JSON 体（更正评论走这条）。 */
	createBodies: () => { issueId: number; userId: number; content: string }[];
	/** 全部请求（零 HTTP 轴的判据）。 */
	requests: () => { method: string; path: string }[];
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

async function startMock(seed: CommentRec[], opts: MockOptions = {}): Promise<MockHandle> {
	const comments = seed.map((c) => ({ ...c }));
	const editBodies: { id: number; body: string; contentType: string }[] = [];
	const createBodies: { issueId: number; userId: number; content: string }[] = [];
	const requests: { method: string; path: string }[] = [];
	let nextId = 900;
	let singleReads = 0;

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		requests.push({ method: req.method ?? "GET", path: url.pathname });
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
				replyJson(res, 200, rec);
				singleReads += 1;
				// 并发写模拟：**读完才**改，于是本次响应仍是旧值，下一次读才是新值。
				if (opts.concurrentAfterReads === singleReads) {
					rec.revisionCount += 1;
					rec.content = `${rec.content}\n<!-- concurrent write -->`;
				}
				return;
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
					if (rec.content !== b) {
						rec.content = b;
						rec.revisionCount += opts.revisionDelta ?? 1;
					}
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
		requests: () => requests,
	};
}

async function withMock<T>(
	seed: CommentRec[],
	fn: (tool: ToolDef, mock: MockHandle) => Promise<T>,
	opts: MockOptions = {}
): Promise<T> {
	const mock = await startMock(seed, opts);
	installBusinessEnv({ server: mock.base });
	try {
		return await fn(loadCommentTool(), mock);
	} finally {
		await mock.stop();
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

/** 一次锚点编辑的工具调用（ref/commentId 固定为夹具种子）。 */
async function editWithEdits(
	tool: ToolDef,
	edits: unknown,
	extra: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
	return parseText(
		await tool.execute("e-edits", {
			action: "edit",
			ref: "demo/proj#12",
			commentId: 501,
			edits,
			...extra,
		})
	);
}

/** 错误信封必须带机器可读的 `details.applied`（调用方据此决定能不能重放）。 */
function appliedOf(payload: Record<string, unknown>): unknown {
	const details = payload.details as Record<string, unknown> | undefined;
	return details?.applied;
}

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
			expect(payload.applied).toBe("yes");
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
			expect(sent[0]?.body).toBe(QUOTED);
			expect(sent[0]?.body).not.toBe(JSON.stringify(QUOTED));
			// #88 的接线坑：类级 @Consumes(application/json)，text/plain → 415
			expect(sent[0]?.contentType).toContain("application/json");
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
			expect(mock.editBodies()[0]?.body).toBe(QUOTE_LEAD);
			expect(mock.comments()[0]?.content).toBe(QUOTE_LEAD);
			expect(mock.comments()[0]?.content.startsWith('""')).toBe(false);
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
			expect(correction?.issueId).toBe(ISSUE_ID);
			expect(correction?.content).toContain(OLD_SENTINEL);
			expect(correction?.content).toContain(NEW_SENTINEL);
			expect(correction?.content).toContain("修正结论中的错误引用");
			// 更正评论是账本条目，不是被改评论的副本
			expect(correction?.content).not.toBe(NEW);
			// 工具层把更正评论 id 回报给调用方（可追溯锚点）
			expect(typeof payload.correctionId).toBe("number");
			expect(payload.correctionId).toBe(mock.comments().at(-1)?.id);
			expect(payload.id).toBe(501);
			// 新文 sha256 也落账本（更正评论可自证「改成了什么」）
			const digest = createHash("sha256").update(NEW).digest("hex");
			expect(payload.sha256).toBe(digest);
			expect(correction?.content).toContain(digest);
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
			expect(appliedOf(payload)).toBe("no");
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
			expect(mock.comments()[0]?.content).toBe(FOREIGN);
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
			expect(mock.comments()[0]?.content).toBe(OLD);
			expect(mock.editBodies()).toHaveLength(0);
			expect(mock.createBodies()).toHaveLength(0);
		});
	});
});

// ---------------------------------------------------------------------------
// #193：锚点编辑（edits）—— 批内全或无 / 判据 / 效果证明 / 并发守卫 / 预检
// ---------------------------------------------------------------------------

describe("guard: onedev_comment action=edit 锚点编辑（pi-onedev#193）", () => {
	it("轴E1 · 部分应用不可能：第 1 条合法 + 第 2 条打偏 ⇒ 零写入、正文逐字节等于快照", async () => {
		const SNAPSHOT = "## 结论\n旧结论一。\n旧结论二。\n";
		await withMock(seedOne(SNAPSHOT), async (tool, mock) => {
			const payload = await editWithEdits(tool, [
				{ oldText: "旧结论一。", newText: "新结论一。" },
				{ oldText: "根本不存在的锚点", newText: "x" },
			]);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("命中 0 次");
			expect(appliedOf(payload)).toBe("no");
			// 全或无：正文**逐字节**等于快照（不是 contains 反向），且零写请求
			expect(mock.comments()[0]?.content).toBe(SNAPSHOT);
			expect(mock.editBodies()).toHaveLength(0);
			expect(mock.createBodies()).toHaveLength(0);
		});
	});

	it("轴E2 · 非增量：两条 edit 都按**原文**定位（增量应用会撞出歧义）", async () => {
		const SNAPSHOT = "foo\nbar\nbaz\n";
		await withMock(seedOne(SNAPSHOT), async (tool, mock) => {
			const payload = await editWithEdits(tool, [
				{ oldText: "foo\n", newText: "foo bar\n" },
				{ oldText: "bar\n", newText: "BAR\n" },
			]);
			expect(payload.status, JSON.stringify(payload)).toBeUndefined();
			expect(payload.applied).toBe("yes");
			expect(mock.comments()[0]?.content).toBe("foo bar\nBAR\nbaz\n");
			expect(mock.editBodies()).toHaveLength(1);
			expect(mock.createBodies()).toHaveLength(1);
		});
	});

	it("轴E3 · 重叠区间拒绝：零写入且点名两条 edit 与区间", async () => {
		const SNAPSHOT = "one\ntwo\nthree\n";
		await withMock(seedOne(SNAPSHOT), async (tool, mock) => {
			const payload = await editWithEdits(tool, [
				{ oldText: "one\ntwo\n", newText: "ONE\n" },
				{ oldText: "two\nthree\n", newText: "THREE\n" },
			]);
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("重叠");
			expect(appliedOf(payload)).toBe("no");
			expect(mock.comments()[0]?.content).toBe(SNAPSHOT);
			expect(mock.editBodies()).toHaveLength(0);
		});
	});

	it("轴E4 · 重叠出现=歧义：aaa 里找 aa ⇒ 拒绝并点名 2 次命中与行号", async () => {
		await withMock(seedOne("aaa"), async (tool, mock) => {
			const payload = await editWithEdits(tool, [{ oldText: "aa", newText: "X" }]);
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("命中 2 次");
			expect(String(payload.message)).toContain("第 1 行");
			expect(mock.comments()[0]?.content).toBe("aaa");
			expect(mock.editBodies()).toHaveLength(0);
		});
	});

	it("轴E5 · 行尾空白宽容是**唯一**放宽项：matchedBy 可见 + 锚点外字节逐字不变", async () => {
		const SNAPSHOT = "前缀 中文：target   \n尾行\n";
		await withMock(seedOne(SNAPSHOT), async (tool, mock) => {
			const payload = await editWithEdits(tool, [{ oldText: "target\n", newText: "TARGET\n" }]);
			expect(payload.status, JSON.stringify(payload)).toBeUndefined();
			expect(mock.comments()[0]?.content).toBe("前缀 中文：TARGET\n尾行\n");
			const deltas = payload.deltas as Record<string, unknown>[];
			expect(deltas).toHaveLength(1);
			expect(deltas[0]?.matchedBy).toBe("trailing-whitespace");
			expect(deltas[0]?.startLine).toBe(1);
			// 更正评论也把命中方式写进账本（人读的那一面）
			expect(mock.createBodies()[0]?.content).toContain("trailing-whitespace");
		});
	});

	it("轴E6 · 不做别的改写：弯引号/全角标点不一致 ⇒ 明确不命中（不静默 ASCII 化）", async () => {
		const SNAPSHOT = "他说：“对”\n尾巴\n";
		await withMock(seedOne(SNAPSHOT), async (tool, mock) => {
			const payload = await editWithEdits(tool, [{ oldText: '他说："对"', newText: "他说：错" }]);
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("命中 0 次");
			expect(mock.comments()[0]?.content).toBe(SNAPSHOT);
			expect(mock.editBodies()).toHaveLength(0);
		});
		// 成功路径同样不得顺带 ASCII 化被触碰行里的全角标点
		await withMock(seedOne(SNAPSHOT), async (tool, mock) => {
			await editWithEdits(tool, [{ oldText: "尾巴", newText: "尾句" }]);
			expect(mock.comments()[0]?.content).toBe("他说：“对”\n尾句\n");
		});
	});

	it("轴E7 · 效果证明：写后 revisionCount 不是 +1 ⇒ applied unknown，且**不写更正评论**", async () => {
		await withMock(
			seedOne("旧文一行\n"),
			async (tool, mock) => {
				const payload = await editWithEdits(tool, [{ oldText: "旧文一行", newText: "新文一行" }]);
				expect(payload.status).toBe("error");
				expect(appliedOf(payload)).toBe("unknown");
				expect(String(payload.message)).toContain("revisionCount");
				// 未知态不得追加更正评论（否则账本上会出现一条指向未确认状态的痕迹）
				expect(mock.createBodies()).toHaveLength(0);
				// 服务端确实被写过（这正是"未知"的含义：状态未确认，不是"没发生"）
				expect(mock.comments()[0]?.content).toBe("新文一行\n");
			},
			{ revisionDelta: 0 }
		);
	});

	it("轴E8 · 并发守卫：POST 前重读到不同 revisionCount ⇒ 拒绝、零写入、applied no", async () => {
		const SNAPSHOT = "旧文一行\n";
		await withMock(
			seedOne(SNAPSHOT),
			async (tool, mock) => {
				const payload = await editWithEdits(tool, [{ oldText: "旧文一行", newText: "新文一行" }]);
				expect(payload.status).toBe("error");
				expect(String(payload.code)).toBe("VALIDATION");
				expect(String(payload.message)).toContain("revisionCount");
				expect(appliedOf(payload)).toBe("no");
				// 零写入：没有编辑 POST，也没有更正评论
				expect(mock.editBodies()).toHaveLength(0);
				expect(mock.createBodies()).toHaveLength(0);
				// 正文是并发写者留下的那份，不是我们的新文
				expect(mock.comments()[0]?.content).toBe(`${SNAPSHOT}\n<!-- concurrent write -->`);
			},
			{ concurrentAfterReads: 1 }
		);
	});

	it("轴E10 · 互斥与形状：同传 / 空数组 / 空锚点 / oldText===newText / 空正文 ⇒ **零 HTTP**", async () => {
		const cases: { label: string; params: Record<string, unknown>; needle: string }[] = [
			{
				label: "content + edits 同传",
				params: { content: "整篇", edits: [{ oldText: "旧", newText: "新" }] },
				needle: "互斥",
			},
			{ label: "edits 空数组", params: { edits: [] }, needle: "为空数组" },
			{ label: "空锚点", params: { edits: [{ oldText: "", newText: "x" }] }, needle: "空字符串" },
			{
				label: "oldText===newText",
				params: { edits: [{ oldText: "旧", newText: "旧" }] },
				needle: "完全相同",
			},
			{ label: "content 空正文", params: { content: "   " }, needle: "新正文为空" },
			{ label: "两者都不给", params: {}, needle: "content 与 edits 至少给一个" },
		];
		for (const c of cases) {
			await withMock(seedOne("旧文\n"), async (tool, mock) => {
				const payload = parseText(
					await tool.execute("e10", {
						action: "edit",
						ref: "demo/proj#12",
						commentId: 501,
						...c.params,
					})
				);
				expect(payload.status, c.label).toBe("error");
				expect(String(payload.code), c.label).toBe("VALIDATION");
				expect(String(payload.message), c.label).toContain(c.needle);
				expect(appliedOf(payload), c.label).toBe("no");
				// 零 HTTP：连一次 me/ref/comment 读都没有发生
				expect(mock.requests(), c.label).toHaveLength(0);
			});
		}
	});

	it("轴E10b · 长度预检：最终正文 > 100,000 字符 ⇒ 拒绝且零写入（服务端会静默 abbreviate）", async () => {
		// (a) content 整篇：零 HTTP
		await withMock(seedOne("旧文\n"), async (tool, mock) => {
			const payload = parseText(
				await tool.execute("e10b", {
					action: "edit",
					ref: "demo/proj#12",
					commentId: 501,
					content: "C".repeat(100_001),
				})
			);
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("100000");
			expect(appliedOf(payload)).toBe("no");
			expect(mock.requests()).toHaveLength(0);
		});
		// (b) 锚点路径：只有拿到原文才知道最终长度 ⇒ 拒绝但零**写**
		const big = `${"B".repeat(99_950)}\nEND\n`;
		await withMock(seedOne(big), async (tool, mock) => {
			const payload = await editWithEdits(tool, [
				{ oldText: "END", newText: `${"E".repeat(100)}ND` },
			]);
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("100000");
			expect(appliedOf(payload)).toBe("no");
			expect(mock.editBodies()).toHaveLength(0);
			expect(mock.createBodies()).toHaveLength(0);
			expect(mock.comments()[0]?.content).toBe(big);
		});
	});

	it("轴E11 · 参数宽容：JSON 字符串形态与单个对象形态都能编辑", async () => {
		await withMock(seedOne("alpha\nbeta\n"), async (tool, mock) => {
			const payload = await editWithEdits(tool, '{"oldText":"beta","newText":"BETA"}');
			expect(payload.status, JSON.stringify(payload)).toBeUndefined();
			expect(mock.comments()[0]?.content).toBe("alpha\nBETA\n");
		});
		await withMock(seedOne("alpha\nbeta\n"), async (tool) => {
			const payload = await editWithEdits(tool, { oldText: "alpha", newText: "ALPHA" });
			expect(payload.status, JSON.stringify(payload)).toBeUndefined();
			const deltas = payload.deltas as Record<string, unknown>[];
			expect(deltas[0]?.matchedBy).toBe("exact");
		});
	});

	it("轴E12 · 成功路径：applied yes + deltas + sha256 + 更正评论含 `### 变更`", async () => {
		const SNAPSHOT = "## 结论\n旧结论。\n第二行。\n";
		await withMock(seedOne(SNAPSHOT), async (tool, mock) => {
			const payload = await editWithEdits(tool, [{ oldText: "旧结论。", newText: "新结论。" }], {
				note: "结论反转",
			});
			expect(payload.status, JSON.stringify(payload)).toBeUndefined();
			expect(payload.applied).toBe("yes");
			expect(typeof payload.sha256).toBe("string");
			const deltas = payload.deltas as Record<string, unknown>[];
			expect(deltas[0]?.anchor).toBe("旧结论。");
			expect(deltas[0]?.startLine).toBe(2);
			expect(deltas[0]?.oldLength).toBe("旧结论。".length);
			// 更正评论：既有 `## 【更正】` 结构，又有逐条 `### 变更` + sha256
			const body = mock.createBodies()[0]?.content ?? "";
			expect(body).toContain("## 【更正】");
			expect(body).toContain("### 变更");
			expect(body).toContain("结论反转");
			expect(body).toContain(String(payload.sha256));
			expect(body).toContain("旧结论。");
			expect(mock.comments()[0]?.content).toBe("## 结论\n新结论。\n第二行。\n");
		});
	});
});

// ---------------------------------------------------------------------------
// 结构性反证：能力必须**可达**（golden 注册面覆盖 tools[1] 的 edit 参数面）
// ---------------------------------------------------------------------------

describe("guard: edit 的可达性负控（pi-onedev#98 / #193）", () => {
	it("从真实注册面删掉 commentId / content / edits ⇒ golden 差异**点名** tools[1] 对应路径", async () => {
		const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
		expect(actual.tools[1]?.name).toBe("onedev_comment");
		const entry = actual.tools[1] as NonNullable<(typeof actual.tools)[number]>;
		const props = entry.parameters.properties as Record<string, unknown>;
		for (const key of ["commentId", "content", "note", "edits"]) {
			expect(Object.hasOwn(props, key), `onedev_comment 缺参数 ${key}（edit 不可达）`).toBe(true);
		}
		// action 枚举必须真的含 edit（否则 ops 能力存在但工具面拿不到）
		const action = props.action as { anyOf?: { const?: string }[] };
		expect((action.anyOf ?? []).map((b) => b.const)).toContain("edit");

		const stripped: ToolSurfaceSnapshot = structuredClone(actual);
		for (const key of ["commentId", "edits"]) {
			Reflect.deleteProperty(
				(stripped.tools[1]?.parameters.properties as Record<string, unknown>) ?? {},
				key
			);
		}
		const diff = diffToolSurfaceSnapshot(stripped, golden);
		for (const key of ["commentId", "edits"]) {
			expect(
				diff.some((d) => d.startsWith(`tools[1].parameters.properties.${key}`)),
				`差异未点名 tools[1].parameters.properties.${key}（实际：${JSON.stringify(diff)}）`
			).toBe(true);
		}
	});
});
