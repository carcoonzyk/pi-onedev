/**
 * 守卫：`onedev_comment action=delete` 的**策略门**（pi-onedev#99）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫（#88 实测已把服务端判词钉死）
 * ---------------------------------------------------------------------------
 * `DELETE /issue-comments/{id}` 是 `dao.remove` —— **硬删**：行消失、`GET` 回 404、
 * changes 流只留一条**不含原文**的 `IssueCommentRemoveData`（"removed comment"）。
 * ⇒ 原文**不可回收**。wayfinder 的 resolution comment 是不可篡改工程账本，
 * 一个顺手可用的删评论工具等于把账本降级成可擦写笔记（`#83` 事故链正是「工具不顺手 → 想旁路」）。
 *
 * 所以本守卫钉的是**策略门**，而不是「删除能用」：
 *   1. 默认关闭（未显式开启 ⇒ 报错且**零 DELETE**）
 *   2. 显式 `reason`（长度下限 10，边界两侧各钉一条：9 红 / 10 绿）
 *   3. 含 wayfinder 决议特征的评论**拒删**（默认正则集合 + 可配置追加列表，坏正则 fail-closed）
 *   4. 删除成功 ⇒ **恰好 1 条**墓碑评论（含 id/作者/时间/reason，**不含原文**）
 *   5. 墓碑自身不可被本票再删（防递归擦除）
 *
 * 全部断言**穿过注册面**（真 import `dist/index.js`、真调默认导出、真 `execute`），
 * 经真实 `OneDevClient` 打本地 mock HTTP —— 不做源码文本 grep。
 */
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

interface ToolDef {
	name: string;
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
// mock OneDev
// ---------------------------------------------------------------------------

const ISSUE_ID = 42;
const NUMBER = 12;
const PROJECT_ID = 7;
const ME = 1;

/** 墓碑标记（与 src/comments.ts 的常量同源；服务端零审计 ⇒ 它是唯一的删除痕迹锚点）。 */
const TOMBSTONE_MARKER = "<!-- pi-onedev:tombstone -->";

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
	deletes: () => number[];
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
	const deletes: number[] = [];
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
			const idx = comments.findIndex((c) => c.id === id);
			if (req.method === "GET") {
				if (idx < 0) return replyJson(res, 404, { error: "comment not found" });
				return replyJson(res, 200, comments[idx]);
			}
			if (req.method === "DELETE") {
				if (idx < 0) return replyJson(res, 404, { error: "comment not found" });
				deletes.push(id);
				// #88：硬删。原文不可回收，changes 流只留一条无内容的 RemoveData。
				comments.splice(idx, 1);
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("");
				return;
			}
		}
		if (url.pathname === "/~api/issue-comments" && req.method === "POST") {
			readBody(req, (b) => {
				const parsed = JSON.parse(b) as { issueId: number; userId: number; content: string };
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
		deletes: () => deletes,
	};
}

const ENV_ENABLE = "PI_ONEDEV_ALLOW_COMMENT_DELETE";
const ENV_GUARD_RES = "PI_ONEDEV_COMMENT_DELETE_GUARD_RES";

/** 在 mock + 指定 env 形态下跑一段工具调用；env 按原样恢复（不留宿主污染）。 */
async function withMock<T>(
	seed: CommentRec[],
	env: { enable?: string; guardRes?: string },
	fn: (tool: ToolDef, mock: MockHandle) => Promise<T>
): Promise<T> {
	const mock = await startMock(seed);
	const saved = {
		server: process.env.PI_ONEDEV_SERVER,
		token: process.env.PI_ONEDEV_TOKEN,
		enable: process.env[ENV_ENABLE],
		guardRes: process.env[ENV_GUARD_RES],
	};
	installBusinessEnv({ server: mock.base });
	if (env.enable === undefined) Reflect.deleteProperty(process.env, ENV_ENABLE);
	else process.env[ENV_ENABLE] = env.enable;
	if (env.guardRes === undefined) Reflect.deleteProperty(process.env, ENV_GUARD_RES);
	else process.env[ENV_GUARD_RES] = env.guardRes;
	try {
		return await fn(loadCommentTool(), mock);
	} finally {
		await mock.stop();
		const restore = (k: string, v: string | undefined) => {
			if (v === undefined) Reflect.deleteProperty(process.env, k);
			else process.env[k] = v;
		};
		restore("PI_ONEDEV_SERVER", saved.server);
		restore("PI_ONEDEV_TOKEN", saved.token);
		restore(ENV_ENABLE, saved.enable);
		restore(ENV_GUARD_RES, saved.guardRes);
	}
}

function parseText(res: { content: [{ text: string }] }): Record<string, unknown> {
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

function seedOne(content: string, id = 601): CommentRec[] {
	return [
		{
			id,
			userId: ME,
			date: "2026-10-20T00:00:00.000+00:00",
			content,
			revisionCount: 0,
			issueId: ISSUE_ID,
		},
	];
}

const PLAIN = "PLAIN-SENTINEL-3311 普通技术笔记，不是账本条目。";
/** 长度下限 10 的两侧：9 必须红，10 必须绿（精确边界，不留容差）。 */
const REASON_9 = "abcdefghi";
const REASON_10 = "abcdefghij";

function deleteCall(tool: ToolDef, commentId: number, reason?: string) {
	return tool.execute("d", {
		action: "delete",
		ref: "demo/proj#12",
		commentId,
		...(reason === undefined ? {} : { reason }),
	});
}

// ---------------------------------------------------------------------------
// 轴 1：默认关闭
// ---------------------------------------------------------------------------

describe("guard: onedev_comment action=delete 默认关闭（pi-onedev#99 轴1）", () => {
	it("轴1 · 未开启 ⇒ 报错，评论仍在且逐字未变，**零 DELETE**", async () => {
		await withMock(seedOne(PLAIN), {}, async (tool, mock) => {
			const payload = parseText(await deleteCall(tool, 601, REASON_10));
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain(ENV_ENABLE);
			expect(mock.deletes()).toEqual([]);
			expect(mock.comments().map((c) => c.content)).toEqual([PLAIN]);
		});
	});

	it('轴1·边界 · 只有 "1"/"true" 算开启；"0"/"yes"/"TRUE"（大小写敏感）一律关闭', async () => {
		for (const value of ["0", "yes", "TRUE", "", " false"]) {
			await withMock(seedOne(PLAIN), { enable: value }, async (tool, mock) => {
				const payload = parseText(await deleteCall(tool, 601, REASON_10));
				expect(payload.status, `enable=${JSON.stringify(value)} 不应放行`).toBe("error");
				expect(mock.deletes()).toEqual([]);
				expect(mock.comments().map((c) => c.content)).toEqual([PLAIN]);
			});
		}
	});
});

// ---------------------------------------------------------------------------
// 轴 2：显式 reason（长度下限精确边界）
// ---------------------------------------------------------------------------

describe("guard: 删除必须带 reason 且 >= 10 字符（pi-onedev#99 轴2）", () => {
	it("轴2 · 缺 reason ⇒ 报错，评论仍在，零 DELETE", async () => {
		await withMock(seedOne(PLAIN), { enable: "1" }, async (tool, mock) => {
			const payload = parseText(await deleteCall(tool, 601));
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("reason");
			expect(mock.deletes()).toEqual([]);
			expect(mock.comments().map((c) => c.content)).toEqual([PLAIN]);
		});
	});

	it("轴2·边界 · 9 字符 ⇒ 红；10 字符 ⇒ 放行（删掉长度校验这条必须红）", async () => {
		await withMock(seedOne(PLAIN), { enable: "1" }, async (tool, mock) => {
			const short = parseText(await deleteCall(tool, 601, REASON_9));
			expect(short.status).toBe("error");
			expect(String(short.code)).toBe("VALIDATION");
			expect(mock.deletes()).toEqual([]);
			expect(mock.comments().map((c) => c.content)).toEqual([PLAIN]);
		});
		await withMock(seedOne(PLAIN), { enable: "1" }, async (tool, mock) => {
			const ok = parseText(await deleteCall(tool, 601, REASON_10));
			expect(ok.status).toBeUndefined();
			expect(mock.deletes()).toEqual([601]);
			expect(mock.comments().map((c) => c.content)).not.toContain(PLAIN);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 3：拒删 wayfinder 决议（默认集合 + 可配置正则，坏正则 fail-closed）
// ---------------------------------------------------------------------------

describe("guard: 拒删含 wayfinder 决议特征的评论（pi-onedev#99 轴3）", () => {
	const LEDGER = "## 【判定】\n- 编辑通道存在，但零审计 ⇒ 账本不可篡改只能由策略层保证。";

	it("轴3 · 命中默认决议标记 ⇒ 拒删，评论仍在，零 DELETE", async () => {
		await withMock(seedOne(LEDGER), { enable: "1" }, async (tool, mock) => {
			const payload = parseText(await deleteCall(tool, 601, REASON_10));
			expect(payload.status).toBe("error");
			expect(String(payload.message)).toContain("【判定】");
			expect(mock.deletes()).toEqual([]);
			expect(mock.comments().map((c) => c.content)).toEqual([LEDGER]);
		});
	});

	it("轴3·负控 · 决议正则**之外**的正文 ⇒ 允许删（证明是正则拦的，不是恒拒）", async () => {
		await withMock(seedOne(PLAIN), { enable: "1" }, async (tool, mock) => {
			const payload = parseText(await deleteCall(tool, 601, REASON_10));
			expect(payload.status).toBeUndefined();
			expect(mock.deletes()).toEqual([601]);
		});
	});

	it("轴3·可配置 · 自定义正则命中 ⇒ 拒删；未命中 ⇒ 放行", async () => {
		const custom = "CUSTOM-MARK-XYZ 这句是自定义拒绝特征。";
		await withMock(seedOne(custom), { enable: "1", guardRes: "CUSTOM-MARK-XYZ" }, async (t, m) => {
			const payload = parseText(await deleteCall(t, 601, REASON_10));
			expect(payload.status).toBe("error");
			expect(m.deletes()).toEqual([]);
			expect(m.comments().map((c) => c.content)).toEqual([custom]);
		});
		await withMock(seedOne(PLAIN), { enable: "1", guardRes: "CUSTOM-MARK-XYZ" }, async (t, m) => {
			const payload = parseText(await deleteCall(t, 601, REASON_10));
			expect(payload.status).toBeUndefined();
			expect(m.deletes()).toEqual([601]);
		});
	});

	it("轴3·坏正则 ⇒ fail-closed（VALIDATION + 零 DELETE），绝不静默忽略", async () => {
		await withMock(seedOne(PLAIN), { enable: "1", guardRes: "([" }, async (tool, mock) => {
			const payload = parseText(await deleteCall(tool, 601, REASON_10));
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain(ENV_GUARD_RES);
			expect(mock.deletes()).toEqual([]);
			expect(mock.comments().map((c) => c.content)).toEqual([PLAIN]);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 4 + 轴 5：墓碑（恰好 1 条、不含原文）与墓碑自身不可删
// ---------------------------------------------------------------------------

describe("guard: 删除后必须留墓碑，且墓碑不可被再删（pi-onedev#99 轴4/5）", () => {
	it("轴4 · 删除成功 ⇒ 评论消失 且 出现**恰好 1 条**墓碑（含 id/作者/时间/reason，不含原文）", async () => {
		await withMock(seedOne(PLAIN), { enable: "1" }, async (tool, mock) => {
			const payload = parseText(await deleteCall(tool, 601, REASON_10));
			expect(payload.status).toBeUndefined();
			expect(mock.deletes()).toEqual([601]);
			// 被删评论确实没了（硬删语义：回读不存在）
			expect(mock.comments().some((c) => c.id === 601)).toBe(false);

			const tombstones = mock.comments().filter((c) => c.content.includes(TOMBSTONE_MARKER));
			expect(tombstones).toHaveLength(1);
			const t = tombstones[0].content;
			expect(t).toContain("601");
			expect(t).toContain(REASON_10);
			// 作者与原评论时间（#88：changes 流只留无内容 RemoveData ⇒ 时间线只能靠本墓碑）
			expect(t).toContain("2026-10-20T00:00:00.000+00:00");
			expect(t).toContain(`userId: ${ME}`);
			// 原文**不得**出现在墓碑里（墓碑不是备份）
			expect(t).not.toContain("PLAIN-SENTINEL-3311");
			expect(typeof payload.tombstoneId).toBe("number");
			expect(payload.tombstoneId).toBe(tombstones[0].id);
		});
	});

	it("轴5 · 墓碑自身不可再删（防递归擦除）", async () => {
		await withMock(seedOne(PLAIN), { enable: "1" }, async (tool, mock) => {
			const first = parseText(await deleteCall(tool, 601, REASON_10));
			const tombstoneId = Number(first.tombstoneId);
			const second = parseText(await deleteCall(tool, tombstoneId, REASON_10));
			expect(second.status).toBe("error");
			expect(String(second.message)).toContain(String(tombstoneId));
			// 墓碑仍在，且只有那一次成功的 DELETE
			expect(mock.comments().some((c) => c.id === tombstoneId)).toBe(true);
			expect(mock.deletes()).toEqual([601]);
		});
	});
});

// ---------------------------------------------------------------------------
// 结构性反证：reason 参数必须**可达**（否则「显式 reason」只是散文）
// ---------------------------------------------------------------------------

describe("guard: delete 的可达性负控（pi-onedev#99）", () => {
	it("从真实注册面删掉 reason ⇒ golden 差异**点名** tools[1].parameters.properties.reason", async () => {
		const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
		const props = actual.tools[1].parameters.properties as Record<string, unknown>;
		expect(Object.hasOwn(props, "reason"), "onedev_comment 缺参数 reason（删除策略门不可达）").toBe(
			true
		);
		const action = props.action as { anyOf?: { const?: string }[] };
		expect((action.anyOf ?? []).map((b) => b.const)).toContain("delete");

		const stripped: ToolSurfaceSnapshot = structuredClone(actual);
		Reflect.deleteProperty(
			(stripped.tools[1].parameters.properties as Record<string, unknown>) ?? {},
			"reason"
		);
		const diff = diffToolSurfaceSnapshot(stripped, golden);
		expect(
			diff.some((d) => d.startsWith("tools[1].parameters.properties.reason")),
			`差异未点名 tools[1].parameters.properties.reason（实际：${JSON.stringify(diff)}）`
		).toBe(true);
	});
});
