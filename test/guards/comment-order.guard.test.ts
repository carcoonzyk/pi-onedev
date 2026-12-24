/**
 * 守卫：`onedev_comment list` 的**稳定排序**（pi-onedev#191；决议 pi-onedev#186）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫
 * ---------------------------------------------------------------------------
 * 服务端 `GET /issues/{id}/comments` 直接 `return issue.getComments()`，而
 * `Issue.comments` 是 Hibernate `@OneToMany` 且**没有 `@OrderBy`** ⇒ SQL 无 ORDER BY，
 * 返回的是**物理/未定义顺序**。更要命的是编辑走 `dao.persist(comment)`，PostgreSQL MVCC
 * 会重写整行 ⇒ 物理位置**漂移**。实测 pi-onedev#175：23 条 `order:"asc"` 的 id/date 非单调
 * （首块 9274–9280 晚于 9254）。
 *
 * 于是"顺序"只能由客户端建立：默认 `(date, id)` 升序（`date` 缺失/非法 ⇒ `-Infinity`，
 * 排最前；`-Infinity` 只是比较器哨兵，**不会序列化**），`desc` 是这条全序的**精确逆序**
 * （不是第二套比较器），且**先排序再切 offset/limit**。响应顶层带 `sort:"created"`，
 * 让调用方无法把"客户端顺序"误读成服务端顺序；不保留 `sort:"server"` 逃生口。
 *
 * 判据一律落在**精确 id 序列 + 严格单调**上，不用 `len()==N`；夹具直接喂乱序 wire 数组
 * （含同刻、同日、null date、非法 date），不依赖 live 实例。
 *
 * 验收轴（#191 / #186）：
 *   1. 乱序 wire → asc 严格 `(date, id)` 单调；null/非法 date 排最前且按 id 升序
 *   2. `desc` 全量 = `reverse(asc)`（逐条相等）
 *   3. 窗口在排序**之后**切：`desc offset:0 limit:N` = 最新 N 条且 newest-first
 *   4. `CommentBrief.revisionCount/edited`（= `revisionCount > 0`；缺失按 0）+ 顶层 `sort:"created"`
 *   5. 上游物理顺序无关（两种洗牌 ⇒ 逐条 id 相等）
 *   6. 不新增 `sort` 参数（schema 无此键；伪造 `sort:"server"` ⇒ `VALIDATION` 点名 `sort`，按 #216 参数面硬拒）
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import {
	installBusinessEnv,
	startBusinessClient,
	stopServer,
} from "../support/business-runtime-fixture.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);
const { listComments } = await import(new URL("../../dist/comments.js", import.meta.url).pathname);

// ---------------------------------------------------------------------------
// 夹具：7 条评论，服务端物理顺序**故意乱序**
// ---------------------------------------------------------------------------

const ISSUE_ID = 42;
const NUMBER = 12;
const PROJECT_ID = 7;

interface WireComment {
	id: number;
	userId?: number;
	date?: string | null;
	content: string;
	revisionCount?: number;
}

/** 物理顺序 = 数组顺序（服务端无 ORDER BY，唯一可信来源是 id/date 本身）。 */
const RAW: WireComment[] = [
	{
		id: 105,
		userId: 1,
		date: "2026-10-02T00:00:00.000+00:00",
		content: "同刻 B",
		revisionCount: 2,
	},
	{ id: 101, userId: 1, date: "2026-10-01T00:00:00.000+00:00", content: "最早", revisionCount: 0 },
	{ id: 999, userId: 1, date: null, content: "date 缺失" },
	{ id: 104, userId: 1, date: "2026-10-02T00:00:00.000+00:00", content: "同刻 A" },
	{ id: 902, userId: 1, date: "not-a-date", content: "date 非法" },
	{ id: 103, userId: 1, date: "2026-10-03T00:00:00.000+00:00", content: "最新", revisionCount: 1 },
	{ id: 102, userId: 1, date: "2026-10-01T00:00:00.000+00:00", content: "同日 B" },
];

/**
 * `(date, id)` 升序的期望序列（手算，不从被测实现推导）：
 *   - `-Infinity` 组（非法 902、缺失 999）按 id 升序 ⇒ 902, 999
 *   - 10-01 同刻组 ⇒ 101, 102（id 升序）
 *   - 10-02 同刻组 ⇒ 104, 105
 *   - 10-03 ⇒ 103
 */
const ASC_IDS = [902, 999, 101, 102, 104, 105, 103];

/** 比较器哨兵的**独立**复算：null/非法 date ↦ -Infinity。 */
function sortTime(c: WireComment): number {
	const t = typeof c.date === "string" ? Date.parse(c.date) : Number.NaN;
	return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

interface ListShape {
	order?: string;
	sort?: string;
	offset?: number;
	limit?: number;
	totalCount?: number;
	returned?: number;
	truncated?: boolean;
	nextOffset?: number | null;
	comments?: {
		id: number;
		userId: number | null;
		date: string | null;
		content: string;
		revisionCount?: number;
		edited?: boolean;
	}[];
	hint?: string;
}

interface MockHandle {
	base: string;
	stop: () => Promise<void>;
}

const replyJson = (res: http.ServerResponse, code: number, body: unknown) => {
	res.writeHead(code, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

/** 真 HTTP 假上游：`GET /issues/{id}/comments` 原样吐出给定**物理顺序**。 */
async function startMock(comments: WireComment[]): Promise<MockHandle> {
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		if (!req.headers.authorization) return replyJson(res, 401, { error: "unauthorized" });
		if (url.pathname === "/~api/users/me") return replyJson(res, 200, { id: 1, name: "alice" });
		if (url.pathname === `/~api/projects/${PROJECT_ID}`)
			return replyJson(res, 200, { id: PROJECT_ID, path: "demo/proj", name: "proj" });
		if (url.pathname === "/~api/issues" && req.method === "GET")
			return replyJson(res, 200, [
				{ id: ISSUE_ID, number: NUMBER, title: "mock issue", state: "Open", projectId: PROJECT_ID },
			]);
		if (url.pathname === `/~api/issues/${ISSUE_ID}/comments` && req.method === "GET")
			return replyJson(res, 200, comments);
		return replyJson(res, 404, { error: "not found" });
	});
	// listen 失败（端口被占等）以 'error' 事件到达，不是 promise reject —— 显式桥接，
	// 否则 helper 会带着一个半开的 server 抛错（句柄泄漏 + unhandled rejection）。
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		});
	} catch (err) {
		server.close();
		throw err;
	}
	const addr = server.address();
	if (addr === null || typeof addr === "string") {
		await stopServer(server);
		throw new Error("mock not ready");
	}
	return { base: `http://127.0.0.1:${addr.port}`, stop: () => stopServer(server) };
}

/** 在真 UDS（生产入口 `makeClient()`）上跑一段调用。 */
async function withClient<T>(fn: (cli: unknown) => Promise<T>): Promise<T> {
	const mock = await startMock(RAW);
	try {
		const cli = await startBusinessClient({ server: mock.base });
		return await fn(cli);
	} finally {
		await mock.stop();
	}
}

interface ToolDef {
	name: string;
	parameters?: { properties?: Record<string, unknown> };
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

function ids(payload: ListShape): number[] {
	return (payload.comments ?? []).map((c) => c.id);
}

async function list(cli: unknown, params: Record<string, unknown>): Promise<ListShape> {
	return (await listComments(cli as never, {
		ref: "demo/proj#12",
		...params,
	})) as ListShape;
}

// ---------------------------------------------------------------------------
// 轴 1：asc 严格单调（乱序 wire → 全序）
// ---------------------------------------------------------------------------

describe("guard: 评论稳定排序（pi-onedev#191 轴1：asc 严格 (date,id) 单调）", () => {
	it("轴1 · 乱序 wire（同刻/同日/null/非法 date）⇒ 精确 id 序列 + 严格单调", async () => {
		await withClient(async (cli) => {
			const r = await list(cli, {});
			expect(r.order).toBe("asc");
			expect(ids(r)).toEqual(ASC_IDS);
			// 严格单调：按**独立复算**的 (date, id) 键逐对比较，>0（不是 >=0：同键必须有 id 兜底）
			const wire = new Map(RAW.map((c) => [c.id, c]));
			const keys = ids(r).map((id) => {
				const c = wire.get(id);
				if (c === undefined) throw new Error(`输出含夹具外 id ${id}`);
				return { t: sortTime(c), id };
			});
			for (let i = 1; i < keys.length; i += 1) {
				const prev = keys[i - 1] as { t: number; id: number };
				const cur = keys[i] as { t: number; id: number };
				const ordered = prev.t < cur.t || (prev.t === cur.t && prev.id < cur.id);
				expect(
					ordered,
					`第 ${i} 对不是严格升序：${JSON.stringify(prev)} → ${JSON.stringify(cur)}`
				).toBe(true);
			}
			// -Infinity 只是比较器哨兵：不得序列化进输出（原始 date 逐字回吐：非法串仍是串、缺失仍是 null）
			expect(r.comments?.[0]?.date).toBe("not-a-date");
			expect(r.comments?.[1]?.date).toBeNull();
			expect(JSON.stringify(r)).not.toContain("Infinity");
		});
	});

	it("轴1·负控 · 服务端物理顺序与 asc 不同（夹具真的有鉴别力，不是恰好同序）", () => {
		expect(RAW.map((c) => c.id)).not.toEqual(ASC_IDS);
		expect(new Set(RAW.map((c) => c.id)).size).toBe(RAW.length);
	});

	it("轴1 · 同日/同刻按 id 升序，null 与非法 date 都在最前（按 id 升序）", async () => {
		await withClient(async (cli) => {
			const r = await list(cli, {});
			const head = ids(r).slice(0, 2);
			expect(head).toEqual([902, 999]); // 两条 -Infinity：id 升序
			const sameDay = ids(r).filter((id) => [101, 102, 104, 105, 103].includes(id));
			expect(sameDay).toEqual([101, 102, 104, 105, 103]);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 2：desc = asc 的精确逆序
// ---------------------------------------------------------------------------

describe("guard: desc 是 asc 的精确逆序（pi-onedev#191 轴2）", () => {
	it("轴2 · 全量 desc 逐条等于 reverse(asc)（含 -Infinity 组）", async () => {
		await withClient(async (cli) => {
			const asc = await list(cli, { limit: RAW.length });
			const desc = await list(cli, { order: "desc", limit: RAW.length });
			expect(ids(asc)).toEqual(ASC_IDS);
			expect(ids(desc)).toEqual([...ASC_IDS].reverse());
			expect(desc.comments).toEqual([...(asc.comments ?? [])].reverse());
			expect(desc.order).toBe("desc");
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 3：先排序再切窗口（newest-first）
// ---------------------------------------------------------------------------

describe("guard: 窗口在排序之后切（pi-onedev#191 轴3）", () => {
	it("轴3 · desc offset:0 limit:3 ⇒ 最新三条 newest-first", async () => {
		await withClient(async (cli) => {
			const r = await list(cli, { order: "desc", limit: 3 });
			expect(ids(r)).toEqual([103, 105, 104]);
			expect(r.offset).toBe(0);
			expect(r.limit).toBe(3);
		});
	});

	it("轴3 · desc 分页并集 == 全量 desc（无重无漏，offset 作用在排序之后）", async () => {
		await withClient(async (cli) => {
			const pages: number[] = [];
			let offset = 0;
			let guard = 0;
			for (;;) {
				const r = await list(cli, { order: "desc", limit: 3, offset });
				pages.push(...ids(r));
				if (r.nextOffset === null || r.nextOffset === undefined) break;
				offset = r.nextOffset;
				guard += 1;
				if (guard > RAW.length) throw new Error("分页不收敛");
			}
			expect(pages).toEqual([...ASC_IDS].reverse());
			expect(new Set(pages).size).toBe(RAW.length);
		});
	});

	it("轴3 · asc 窗口同样是排序后切片：offset:3 limit:2 ⇒ [102,104]", async () => {
		await withClient(async (cli) => {
			const r = await list(cli, { offset: 3, limit: 2 });
			expect(ids(r)).toEqual(ASC_IDS.slice(3, 5));
		});
	});

	it("轴3 · totalCount/truncated/nextOffset 语义不变（排序不改变窗口契约）", async () => {
		await withClient(async (cli) => {
			const head = await list(cli, { limit: 3 });
			expect(head.totalCount).toBe(RAW.length);
			expect(head.returned).toBe(3);
			expect(head.truncated).toBe(true);
			expect(head.nextOffset).toBe(3);
			const tail = await list(cli, { offset: 3, limit: 4 });
			expect(tail.returned).toBe(RAW.length - 3);
			expect(tail.truncated).toBe(false);
			expect(tail.nextOffset).toBeNull();
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 4：revisionCount / edited / 顶层 sort
// ---------------------------------------------------------------------------

describe('guard: revisionCount + edited + sort:"created"（pi-onedev#191 轴4）', () => {
	it("轴4 · edited === (revisionCount > 0)；缺失按 0", async () => {
		await withClient(async (cli) => {
			const r = await list(cli, { limit: RAW.length });
			const byId = new Map((r.comments ?? []).map((c) => [c.id, c]));
			const expected: Record<number, { revisionCount: number; edited: boolean }> = {
				105: { revisionCount: 2, edited: true },
				103: { revisionCount: 1, edited: true },
				101: { revisionCount: 0, edited: false },
				104: { revisionCount: 0, edited: false }, // 字段缺失
				999: { revisionCount: 0, edited: false }, // date 缺失 + revisionCount 缺失
				902: { revisionCount: 0, edited: false },
				102: { revisionCount: 0, edited: false },
			};
			for (const [id, want] of Object.entries(expected)) {
				const got = byId.get(Number(id));
				expect(got, `缺 id ${id}`).toBeDefined();
				expect(got?.revisionCount, `id ${id} revisionCount`).toBe(want.revisionCount);
				expect(got?.edited, `id ${id} edited`).toBe(want.edited);
				// 派生字段必须自洽（不是两套独立真相）
				expect(got?.edited).toBe((got?.revisionCount ?? 0) > 0);
			}
		});
	});

	it('轴4 · asc 与 desc 响应都带顶层 sort:"created"（不承诺编辑时间排序）', async () => {
		await withClient(async (cli) => {
			for (const order of ["asc", "desc"] as const) {
				const r = await list(cli, { order });
				expect(r.sort, `order=${order}`).toBe("created");
				// #190 决议：不做 last-edited 视图 —— 这两个键**不得**出现（防能力被偷偷加回来又不保真）
				expect(Object.hasOwn(r, "editedCoverage")).toBe(false);
				expect(Object.hasOwn(r, "lastEditedAt")).toBe(false);
			}
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 5：上游物理顺序无关
// ---------------------------------------------------------------------------

describe("guard: 上游物理顺序无关（pi-onedev#191 轴5）", () => {
	it("轴5 · 两种洗牌（原序 / 逆序）⇒ 逐条 id 相等（排序不读带宽顺序）", async () => {
		const first = await withMockClient(RAW, async (cli) =>
			ids(await list(cli, { limit: RAW.length }))
		);
		const second = await withMockClient([...RAW].reverse(), async (cli) =>
			ids(await list(cli, { limit: RAW.length }))
		);
		expect(first).toEqual(ASC_IDS);
		expect(second).toEqual(first);
	});
});

// ---------------------------------------------------------------------------
// 轴 6：不新增 sort 参数（#186 Q3 不保留 server 逃生口）
// ---------------------------------------------------------------------------

describe("guard: 不新增 sort 参数（pi-onedev#191 轴6）", () => {
	it("轴6 · 工具 schema 里没有 sort 键（order 仍只接受 asc|desc）", () => {
		const tool = loadCommentTool();
		const props = tool.parameters?.properties ?? {};
		expect(Object.keys(props)).toContain("order");
		expect(Object.keys(props)).not.toContain("sort");
	});

	it('轴6 · 伪造 sort:"server" 被参数面硬拒（逃生口不存在；pi-onedev#216 ②）', async () => {
		const tool = loadCommentTool();
		const mock = await startMock(RAW);
		installBusinessEnv({ server: mock.base });
		try {
			const baseline = JSON.parse(
				(await tool.execute("t1", { action: "list", ref: "demo/proj#12", limit: RAW.length }))
					.content[0].text
			) as ListShape;
			const forgedRes = await tool.execute("t2", {
				action: "list",
				ref: "demo/proj#12",
				limit: RAW.length,
				sort: "server",
			});
			const forgedText = forgedRes.content[0].text;
			const envelope = JSON.parse(forgedText) as {
				status?: string;
				code?: string;
				message?: string;
			};
			expect(ids(baseline)).toEqual(ASC_IDS);
			expect(envelope.status).toBe("error");
			expect(envelope.code).toBe("VALIDATION");
			expect(envelope.message ?? "").toContain("sort");
		} finally {
			await mock.stop();
		}
	});
});

/** 以指定物理顺序起 mock 并跑一段调用（轴5 用）。 */
async function withMockClient<T>(
	comments: WireComment[],
	fn: (cli: unknown) => Promise<T>
): Promise<T> {
	const mock = await startMock(comments);
	try {
		const cli = await startBusinessClient({ server: mock.base });
		return await fn(cli);
	} finally {
		await mock.stop();
	}
}
