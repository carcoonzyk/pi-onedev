/**
 * 守卫：`onedev_comment action=list` 的**客户端窗口化**（pi-onedev#83）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫
 * ---------------------------------------------------------------------------
 * 服务端 `GET /issues/{id}/comments` **不接受 offset/count**（#88 实测：
 * `Unexpected query params: [offset, count]`，IssueResource.java 无分页参数），
 * 返回的是**全量数组**。旧实现 `comments.slice(0, limit ?? 50)` 是**从头截断**：
 * 长命工单（wayfinder 地图、grilling 票）的最新裁决在尾部，**结构性不可达**；
 * 且返回值没有任何字段能告诉调用方"一共有几条 / 还有没有更早的"——静默截断。
 *
 * 因此窗口化只能在**客户端**做，能省的是**上下文**（服务端仍回全量，带宽一分不省，
 * 本票**不承诺**带宽优化）。判据必须落在"拿到的到底是哪几条"上：精确 id 序列 +
 * totalCount 对账 + 不变式全域扫描，而不是 `len()==N`。
 *
 * 验收轴（对工单 #83）：
 *   1. >2×limit 的夹具上 `order=desc, limit=N` 返回**最后 N 条**，首条 id 精确等于最新评论 id
 *   2. `asc` 默认行为与今日**逐条 id 相等**（向后兼容；改默认顺序必须红）
 *   3. `offset` 超出总数 ⇒ 空集、不 panic、不返回首条
 *   4. 上限路径**响亮失败**；窗口截断必须由 `truncated` 显式告知（静默截断反证）
 *   5. `totalCount` 与实际评论数相等（与 OneDev 侧计数对账）
 */
import http from "node:http";
import { describe, expect, it } from "vitest";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);
const { listComments } = await import(new URL("../../dist/comments.js", import.meta.url).pathname);

// ---------------------------------------------------------------------------
// 夹具：9 条评论（> 2× 所有用到的 limit），id 101..109 严格递增
// ---------------------------------------------------------------------------

const ISSUE_ID = 42;
const NUMBER = 12;
const PROJECT_ID = 7;
const RAW = Array.from({ length: 9 }, (_v, i) => ({
	id: 101 + i,
	userId: 1,
	date: `2026-10-2${i % 10}T00:00:0${i % 10}.000+00:00`,
	content: `评论 #${101 + i}`,
}));
/** 最新评论 id（尾部裁决）。 */
const NEWEST_ID = 109;
/** 最早评论 id。 */
const OLDEST_ID = 101;
const IDS = RAW.map((c) => c.id);

interface MockHandle {
	base: string;
	stop: () => Promise<void>;
}

const replyJson = (res: http.ServerResponse, code: number, body: unknown) => {
	res.writeHead(code, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

async function startMock(): Promise<MockHandle> {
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
			return replyJson(res, 200, RAW);
		return replyJson(res, 404, { error: "not found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (addr === null || typeof addr === "string") throw new Error("mock not ready");
	return {
		base: `http://127.0.0.1:${addr.port}`,
		stop: () =>
			new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
	};
}

/** 在 mock 上跑一段调用；env 变量按原样恢复（不留宿主污染）。 */
async function withMock<T>(fn: (base: string) => Promise<T>): Promise<T> {
	const mock = await startMock();
	const savedServer = process.env.PI_ONEDEV_SERVER;
	const savedToken = process.env.PI_ONEDEV_TOKEN;
	process.env.PI_ONEDEV_SERVER = mock.base;
	process.env.PI_ONEDEV_TOKEN = "mock-token-abcdef123456";
	try {
		return await fn(mock.base);
	} finally {
		await mock.stop();
		if (savedServer === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
		else process.env.PI_ONEDEV_SERVER = savedServer;
		if (savedToken === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
		else process.env.PI_ONEDEV_TOKEN = savedToken;
	}
}

/** 直接建一个指向 mock 的真实 client（ops 层测试用）。 */
async function withClient<T>(fn: (cli: unknown) => Promise<T>): Promise<T> {
	const mock = await startMock();
	const { DirectOneDevClient } = await import(
		new URL("../../dist/client.js", import.meta.url).pathname
	);
	try {
		const cli = new DirectOneDevClient({
			name: "tester",
			server: mock.base,
			token: "mock-token-abcdef123456",
		});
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

interface ListShape {
	order?: string;
	offset?: number;
	limit?: number;
	totalCount?: number;
	returned?: number;
	truncated?: boolean;
	nextOffset?: number | null;
	comments?: { id: number; content: string }[];
	hint?: string;
	status?: string;
	code?: string;
	message?: string;
}

function ids(payload: ListShape): number[] {
	return (payload.comments ?? []).map((c) => c.id);
}

// ---------------------------------------------------------------------------
// 轴 1：最新 N 条（穿过工具面 —— 能力必须用户可达）
// ---------------------------------------------------------------------------

describe("guard: onedev_comment list 窗口化（pi-onedev#83）", () => {
	it("轴1 · order=desc, limit=4 ⇒ 最后 4 条，首条 id == 最新评论 id（109）", async () => {
		await withMock(async () => {
			const tool = loadCommentTool();
			const res = await tool.execute("c1", {
				action: "list",
				ref: "demo/proj#12",
				order: "desc",
				limit: 4,
			});
			const payload = JSON.parse(res.content[0].text) as ListShape;
			// 精确 id 序列（不是 len()==4）
			expect(ids(payload)).toEqual([109, 108, 107, 106]);
			expect(ids(payload)[0]).toBe(NEWEST_ID);
			expect(payload.order).toBe("desc");
			expect(payload.offset).toBe(0);
			expect(payload.limit).toBe(4);
			// 轴5：totalCount 与 OneDev 侧计数对账
			expect(payload.totalCount).toBe(RAW.length);
			expect(payload.returned).toBe(4);
			// 轴4：窗口没覆盖全部 ⇒ 显式 truncated（不是静默截断）
			expect(payload.truncated).toBe(true);
			expect(payload.nextOffset).toBe(4);
			expect(typeof payload.hint).toBe("string");
		});
	});

	it("轴1·续页 · order=desc, offset=nextOffset 续到尾部（并集 == 全量倒序）", async () => {
		await withClient(async (cli) => {
			const first = await listComments(cli as never, {
				ref: "demo/proj#12",
				order: "desc",
				limit: 4,
			});
			const second = await listComments(cli as never, {
				ref: "demo/proj#12",
				order: "desc",
				limit: 4,
				offset: first.nextOffset ?? -1,
			});
			expect([...first.comments, ...second.comments].map((c) => c.id)).toEqual([
				109, 108, 107, 106, 105, 104, 103, 102,
			]);
			expect(second.nextOffset).toBe(8);
		});
	});

	// -----------------------------------------------------------------------
	// 轴 2：asc 默认行为与今日逐条相等
	// -----------------------------------------------------------------------

	it("轴2 · 不传 order ⇒ asc，逐条 id 等于旧 slice(0,limit) 的结果", async () => {
		await withClient(async (cli) => {
			for (const limit of [1, 4, 9, 50]) {
				const r = await listComments(cli as never, { ref: "demo/proj#12", limit });
				// 旧实现（今日行为）的精确投影：slice(0, limit) 的 id 序列
				expect(r.comments.map((c) => c.id)).toEqual(IDS.slice(0, limit));
				expect(r.order).toBe("asc");
			}
		});
	});

	it("轴2·负控 · 把默认顺序改成 desc 必须红（同一断言在 desc 下不成立）", async () => {
		await withClient(async (cli) => {
			const desc = await listComments(cli as never, {
				ref: "demo/proj#12",
				limit: 4,
				order: "desc",
			});
			expect(desc.comments.map((c) => c.id)).not.toEqual(IDS.slice(0, 4));
			expect(desc.comments.map((c) => c.id)).toEqual([...IDS].reverse().slice(0, 4));
		});
	});

	// -----------------------------------------------------------------------
	// 轴 3：offset 越界
	// -----------------------------------------------------------------------

	it("轴3 · offset 超出总数 ⇒ 空集、不 panic、不返回首条", async () => {
		await withClient(async (cli) => {
			for (const offset of [RAW.length, RAW.length + 1, 999]) {
				const r = await listComments(cli as never, { ref: "demo/proj#12", offset, limit: 4 });
				expect(r.comments).toEqual([]);
				expect(r.returned).toBe(0);
				expect(r.nextOffset).toBeNull();
				// 不静默退化成"从头开始"
				expect(r.comments.map((c) => c.id)).not.toContain(OLDEST_ID);
				expect(r.totalCount).toBe(RAW.length);
			}
		});
	});

	// -----------------------------------------------------------------------
	// 轴 4：上限路径 + 静默截断反证
	// -----------------------------------------------------------------------

	it("轴4 · limit 超过客户端上限 ⇒ 响亮失败（VALIDATION），不静默钳制", async () => {
		await withClient(async (cli) => {
			let caught: unknown;
			try {
				await listComments(cli as never, { ref: "demo/proj#12", limit: 201 });
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(Error);
			expect((caught as { code?: string }).code).toBe("VALIDATION");
			expect(String((caught as Error).message)).toContain("200");
		});
	});

	it("轴4 · 静默截断反证：旧 slice(0,limit) 形态无法提供 truncated/totalCount", async () => {
		// 旧实现形状（今日行为）：{ id, userId, date, content } 数组
		const legacy = RAW.slice(0, 4).map((c) => ({
			id: c.id,
			userId: c.userId,
			date: c.date,
			content: c.content,
		}));
		// 静默丢了 5 条，调用方无从得知 —— 这正是本票要消灭的形态
		expect(legacy.length).toBe(4);
		expect(Object.hasOwn(legacy as unknown as object, "totalCount")).toBe(false);
		expect(Object.hasOwn(legacy as unknown as object, "truncated")).toBe(false);
		// 新契约必须**自带**这两个字段；删掉 truncated 时下面这条会点名爆红
		await withClient(async (cli) => {
			const r = await listComments(cli as never, { ref: "demo/proj#12", limit: 4 });
			expect(Object.hasOwn(r, "truncated")).toBe(true);
			expect(r.truncated).toBe(true);
			expect(r.totalCount).toBe(RAW.length);
		});
	});

	// -----------------------------------------------------------------------
	// 全域不变式（轴 5 的对账 + 窗口切片正确性）：数据定义域，不是位置哨兵
	// -----------------------------------------------------------------------

	it("轴5 · 全域扫描 offset×limit×order：切片正确 + totalCount 对账 + 不变式成立", async () => {
		await withClient(async (cli) => {
			const orders = ["asc", "desc"] as const;
			const limits = [1, 3, 4, 9, 10];
			const offsets = Array.from({ length: RAW.length + 3 }, (_v, i) => i);
			let cases = 0;
			for (const order of orders) {
				const ordered = order === "desc" ? [...RAW].reverse() : RAW;
				for (const limit of limits) {
					for (const offset of offsets) {
						const r = await listComments(cli as never, {
							ref: "demo/proj#12",
							order,
							limit,
							offset,
						});
						const view = `${order}/limit=${limit}/offset=${offset}`;
						const expected = ordered.slice(offset, offset + limit);
						expect(
							r.comments.map((c) => c.id),
							view
						).toEqual(expected.map((c) => c.id));
						// 单一真相：totalCount 恒等于服务端评论数
						expect(r.totalCount, view).toBe(RAW.length);
						expect(r.returned, view).toBe(expected.length);
						// 不变式（#112 收紧）：truncated ⇔ **窗口之后**还有未返回的评论。
						// 修正说明：原判据是 `returned < totalCount`（即 `expected.length < RAW.length`），
						// 它在 offset>0 时会把"已经读到尾部"报成 truncated:true 而 nextOffset 又是 null
						// —— 一对自相矛盾的字段。`#112` 把判据收敛到"起点 + 返回条数 < 总数"，
						// 于是 truncated ⇔ nextOffset !== null 恒成立（单一真相在 src/list-envelope.ts）。
						const next = Math.min(offset, RAW.length) + expected.length;
						expect(r.truncated, view).toBe(next < RAW.length);
						expect(r.nextOffset, view).toBe(next < RAW.length ? next : null);
						// 一致性：两个字段不许各说各话。
						expect(r.truncated, view).toBe(r.nextOffset !== null);
						cases += 1;
					}
				}
			}
			// 防空集恒真：扫描域必须真的被走满（2 顺序 × 5 limit × 12 offset）
			expect(cases).toBe(orders.length * limits.length * offsets.length);
		});
	});

	it("轴5·夹具自检：9 条评论 > 2× 用到的最大窗口 limit=4（防夹具过浅）", () => {
		expect(RAW.length).toBeGreaterThan(2 * 4);
		expect(new Set(IDS).size).toBe(RAW.length);
		expect(IDS).toEqual([...IDS].sort((a, b) => a - b));
	});
});
