/**
 * 守卫：列表完整性契约 `{returned, truncated, nextOffset}`（pi-onedev#112）。
 *
 * ---------------------------------------------------------------------------
 * 病的不是"输出不整齐"，是**冒充**
 * ---------------------------------------------------------------------------
 * `onedev_issue list` 的字段名叫 `total`，值却是**返回条数**；`onedev_act` 的 pulls / builds /
 * iterations 干脆**零**完整性告知。于是调用方只能靠数长度猜"这是不是全集"——本轮已被骗过两次
 * （把 count=50 的满页当成服务端截断；把两组各 50 条当成"完美互补"）。工具若让人怀疑
 * "这是不是全集"，就会诱导旁路，而地图终点判据是"agent 不必想旁路"。
 *
 * ## 判据全部穿过注册面，落在**真 HTTP + 真响应体**上
 * 夹具是 1673 行的真分页服务（`#112` 轴 4 的规模背景），工具走真规则：
 * 真 import `dist/index.js` → 真 `registerTool` → 真 `execute` → 真 `fetch`。
 * 断言落在**返回体的 key 投影**与**字段值**上，不做源码文本匹配。
 *
 * ## 负控（轴 1/轴 3 的"回退/恒真必须点名红"）
 * `completenessViolations()` 是本文件的判据函数：它同时施加于**真响应**（必须 `[]`）与
 * **人为变异的响应**（必须点名具体字段）。只有后者证明它**有鉴别力**：
 *   - 回退形态（删掉 `truncated`、塞回 `total: <返回条数>`）⇒ 点名 `truncated` + `total`；
 *   - 恒 `true` 形态（总数只有 5 却报 truncated:true）⇒ 点名 `truncated`（轴 3）；
 *   - 恒 `false` 形态（总数 1673 只给 250 却报 truncated:false）⇒ 点名 `truncated`（轴 1）；
 *   - `truncated` 与 `nextOffset` 各说各话 ⇒ 点名一致性轴。
 */
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const { default: register } = await import(
	new URL("../../dist/index.js", import.meta.url).pathname
);

/** 轴 4 的规模背景：全站 1673 张票。 */
const TOTAL = 1673;
/** 轴 4 的请求窗口：> 服务端单页上限 100，必然跨页。 */
const WINDOW = 250;

/** 完整性字段词表（投影即按它取 key，新增字段必须先进词表）。 */
const COMPLETENESS_KEYS = ["returned", "truncated", "nextOffset", "totalCount", "total"] as const;
/** 所有分页列表都必须**恰好**给出的核心三件套。 */
const CORE = ["nextOffset", "returned", "truncated"];

type Payload = Record<string, unknown>;

/** 观测事实：本次窗口返回了几行、起点、以及（若廉价可知）匹配总数。 */
interface Observed {
	returned: number;
	start?: number;
	totalKnown?: number;
}

/** 完整性投影（按词表取 present keys，排序后可比）：`toContain` 式弱断言在这里被排除。 */
function projection(payload: Payload): string[] {
	return COMPLETENESS_KEYS.filter((k) => k in payload).sort();
}

/** 判据：返回体相对观测事实的完整性违规清单，每条都**点名字段**。空 = 合规。 */
function completenessViolations(payload: Payload, observed: Observed): string[] {
	const out: string[] = [];
	const start = observed.start ?? 0;
	const { returned, truncated, nextOffset } = payload as {
		returned?: unknown;
		truncated?: unknown;
		nextOffset?: unknown;
	};
	if (!("returned" in payload)) out.push("缺 returned");
	else if (returned !== observed.returned)
		out.push(`returned=${String(returned)} ≠ ${observed.returned}`);
	if (!("truncated" in payload)) out.push("缺 truncated");
	else if (typeof truncated !== "boolean") out.push("truncated 非布尔");
	if (!("nextOffset" in payload)) out.push("缺 nextOffset");
	// 本票核心：`total` 不许以"返回条数"的身份活着（真总数拿不到就省略）。
	if ("total" in payload) out.push(`禁止字段 total（实际 ${String(payload.total)}）`);
	if (typeof truncated === "boolean") {
		if (observed.totalKnown !== undefined) {
			const expected = start + observed.returned < observed.totalKnown;
			if (truncated !== expected)
				out.push(
					`truncated=${String(truncated)} ≠ 期望 ${String(expected)}（总数 ${observed.totalKnown}）`
				);
		}
		if ("nextOffset" in payload && truncated !== (nextOffset !== null)) {
			out.push(`truncated=${String(truncated)} 与 nextOffset=${String(nextOffset)} 不一致`);
		}
		if (truncated && nextOffset !== start + observed.returned) {
			out.push(`nextOffset=${String(nextOffset)} ≠ 续读点 ${start + observed.returned}`);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// 夹具：1673 行的真分页服务（每端点都做 offset/count 切片，绝不"给多少要多少"）
// ---------------------------------------------------------------------------

interface Fake {
	requests: { path: string; params: URLSearchParams }[];
	base: string;
}

let totalRows = TOTAL;

function slice(params: URLSearchParams, make: (i: number) => unknown) {
	const offset = Number(params.get("offset") ?? 0);
	const count = Number(params.get("count") ?? 0);
	const rows = Math.min(count, Math.max(0, totalRows - offset));
	return Array.from({ length: rows }, (_v, i) => make(offset + i));
}

function startFake(): Promise<Fake> {
	const requests: Fake["requests"] = [];
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://fake");
		const p = url.pathname;
		const sp = url.searchParams;
		requests.push({ path: p, params: sp });
		const json = (body: unknown) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (p === "/~api/users/me") return json({ id: 1, name: "guard" });
		if (p === "/~api/projects") return json([{ id: 7, name: "proj", path: "demo/proj" }]);
		if (p === "/~api/projects/7") return json({ id: 7, name: "proj", path: "demo/proj" });
		if (p === "/~api/issues") {
			const q = sp.get("query") ?? "";
			// 子票查询（`any "Parent Issue" matching (…)`）与列表查询都拿整页；
			// 只有引用解析（`"Number" is "12"` 且不是子票查询）才只要一行。
			if (!/"Parent Issue"/.test(q) && /"Number" is/.test(q))
				return json([{ id: 101, number: 12, title: "issue 12", state: "Open", projectId: 7 }]);
			return json(
				slice(sp, (i) => ({
					id: i + 1,
					number: i + 1,
					title: `issue ${i + 1}`,
					state: "Open",
					projectId: 7,
				}))
			);
		}
		// 评论端点**没有** offset/count（#88 实测）⇒ 服务端恒回全量数组。
		if (/^\/~api\/issues\/\d+\/comments$/.test(p))
			return json(
				Array.from({ length: totalRows }, (_v, i) => ({
					id: i + 1,
					user: { id: 1 },
					content: `c${i + 1}`,
				}))
			);
		// 工单所属迭代：服务端回**全量数组**（无 offset/count）⇒ 总数廉价可知。
		if (/^\/~api\/issues\/\d+\/iterations$/.test(p))
			return json([
				{ id: 1, name: "sprint 1", project: { id: 7, path: "demo/proj" } },
				{ id: 2, name: "sprint 2", project: { id: 7, path: "demo/proj" } },
			]);
		if (p === "/~api/pulls")
			return json(slice(sp, (i) => ({ id: i + 1, number: i + 1, title: `pr ${i + 1}` })));
		if (p === "/~api/builds")
			return json(
				slice(sp, (i) => ({ id: i + 1, number: i + 1, status: "SUCCESSFUL", jobName: `job${i}` }))
			);
		if (/^\/~api\/projects\/\d+\/iterations$/.test(p))
			return json(
				slice(sp, (i) => ({
					id: i + 1,
					name: `sprint ${i + 1}`,
					project: { id: 7, path: "demo/proj" },
				}))
			);
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "not found" }));
	});
	return new Promise((resolve, reject) => {
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (!addr || typeof addr === "string") throw new Error("fake server failed to listen");
			resolve({ requests, base: `http://127.0.0.1:${addr.port}` });
		});
	});
}

interface ToolDef {
	name: string;
	execute: (id: string, params: Payload) => Promise<{ content: [{ text: string }] }>;
}
const defs: ToolDef[] = [];
register({
	on() {},
	registerTool(def: ToolDef) {
		defs.push(def);
	},
	registerCommand() {},
	async notify() {},
} as never);

function tool(name: string): ToolDef {
	const def = defs.find((d) => d.name === name);
	if (!def) throw new Error(`${name} not registered`);
	return def;
}

async function call(name: string, params: Payload): Promise<Payload> {
	const res = await tool(name).execute("id", params);
	return JSON.parse(res.content[0].text) as Payload;
}

/**
 * 五个列表 action（同一份判据施加于全部）。
 *
 * `window` 的差异**是被声明的、不是被掩盖的**：评论窗口是**客户端**窗口（`#83` 的
 * `MAX_COMMENT_WINDOW=200` 硬上限，超限响亮报错），所以它用 200；其余四个是服务端分页，
 * 用 `#112` 轴 4 要求的 250（跨 100/100/50 三页）。
 */
const LISTS: {
	name: string;
	payloadKey: string;
	window?: number;
	run: (limit: number) => Promise<Payload>;
}[] = [
	{
		name: "onedev_issue list",
		payloadKey: "issues",
		run: (limit) => call("onedev_issue", { action: "list", project: "demo/proj", limit }),
	},
	{
		name: "onedev_comment list",
		payloadKey: "comments",
		// 客户端窗口上限 200（#83；超限是 VALIDATION，不是静默钳制）——声明而非绕过。
		window: 200,
		run: (limit) => call("onedev_comment", { action: "list", ref: "demo/proj#12", limit }),
	},
	{
		name: "onedev_act pulls",
		payloadKey: "pulls",
		run: (limit) => call("onedev_act", { action: "pulls", limit }),
	},
	{
		name: "onedev_act builds",
		payloadKey: "builds",
		run: (limit) => call("onedev_act", { action: "builds", limit }),
	},
	{
		name: "onedev_act iterations (project)",
		payloadKey: "iterations",
		run: (limit) => call("onedev_act", { action: "iterations", project: "demo/proj", limit }),
	},
];

let fake: Fake;
const savedServer = process.env.PI_ONEDEV_SERVER;
const savedToken = process.env.PI_ONEDEV_TOKEN;

beforeAll(async () => {
	fake = await startFake();
	process.env.PI_ONEDEV_SERVER = fake.base;
	process.env.PI_ONEDEV_TOKEN = "guard-token";
});
afterAll(() => {
	// 夹具复原：环境变量不许泄漏到同进程的其它测试文件。
	if (savedServer === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
	else process.env.PI_ONEDEV_SERVER = savedServer;
	if (savedToken === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
	else process.env.PI_ONEDEV_TOKEN = savedToken;
});

describe("轴1/轴4：limit 小于匹配总数 ⇒ returned == limit 且 truncated === true（1673 行背景）", () => {
	for (const list of LISTS) {
		it(`${list.name}: limit=${WINDOW} ⇒ returned == limit / truncated:true / nextOffset == limit`, async () => {
			totalRows = TOTAL;
			const window = list.window ?? WINDOW;
			const payload = await list.run(window);
			const items = payload[list.payloadKey] as unknown[];
			expect(
				completenessViolations(payload, { returned: window, totalKnown: TOTAL }),
				`${list.name}: ${JSON.stringify(payload).slice(0, 400)}`
			).toEqual([]);
			// 值精确钉死（不是"非空"/"真值"）：规模 1673 > 250 的事实必须体现在响应里。
			expect(payload.returned).toBe(window);
			expect(payload.truncated).toBe(true);
			expect(payload.nextOffset).toBe(window);
			// 完整性字段必须与 payload 自洽（returned 说的就是它给的行数）。
			expect(items.length, `${list.name}: returned 与 payload 行数不一致`).toBe(payload.returned);
		});
	}
});

describe("轴3：未截断路径（匹配总数 < limit）⇒ truncated === false 且 nextOffset === null", () => {
	for (const list of LISTS) {
		it(`${list.name}: 5 行 < limit ⇒ returned=5 / truncated:false / nextOffset:null`, async () => {
			totalRows = 5;
			try {
				const payload = await list.run(list.window ?? WINDOW);
				expect(
					completenessViolations(payload, { returned: 5, totalKnown: 5 }),
					`${list.name}: ${JSON.stringify(payload).slice(0, 400)}`
				).toEqual([]);
				expect(payload.returned).toBe(5);
				expect(payload.truncated).toBe(false);
				expect(payload.nextOffset).toBeNull();
			} finally {
				totalRows = TOTAL;
			}
		});
	}
});

describe("轴2：所有列表类 action 的完整性投影**精确相等**（逐 key，不是「至少包含」）", () => {
	it("核心三件套逐 key 相等；totalCount 只在「总数廉价可知」的面上出现；total 一律缺席", async () => {
		totalRows = TOTAL;
		const seen: { name: string; keys: string[] }[] = [];
		for (const list of LISTS) {
			seen.push({ name: list.name, keys: projection(await list.run(list.window ?? WINDOW)) });
		}
		// 工单所属迭代：服务端回全量数组 ⇒ 总数廉价可知 ⇒ 多一个**真的** totalCount。
		const issueIterations = await call("onedev_act", {
			action: "iterations",
			iterationAction: "list",
			ref: "demo/proj#12",
		});
		expect(issueIterations.totalCount).toBe(2);
		expect(issueIterations.returned).toBe(2);
		expect(issueIterations.truncated).toBe(false);
		expect(issueIterations.nextOffset).toBeNull();
		seen.push({ name: "onedev_act iterations (issue)", keys: projection(issueIterations) });

		// 全域：`total` 在任何列表面上都不许出现（"冒充"就是这个字段）。
		expect(seen.filter((s) => s.keys.includes("total"))).toEqual([]);
		// 核心三件套：全部恰好是这三把 key（集合精确相等）。
		for (const s of seen)
			expect(
				s.keys.filter((k) => CORE.includes(k)),
				s.name
			).toEqual(CORE);
		// totalCount 的出现面被**机器化声明**：只有两处"服务端返全量数组"的面。
		expect(seen.filter((s) => s.keys.includes("totalCount")).map((s) => s.name)).toEqual([
			"onedev_comment list",
			"onedev_act iterations (issue)",
		]);
		// 词表外的新 key 不许偷偷出现（防止"再加一个没人认识的完整性字段"）。
		for (const s of seen) {
			expect(
				s.keys.every((k) => (COMPLETENESS_KEYS as readonly string[]).includes(k)),
				s.name
			).toBe(true);
		}
	});

	it("负控·词表判据有鉴别力：塞一个词表外字段 ⇒ 投影越界", () => {
		const rogue: Payload = { returned: 1, truncated: false, nextOffset: null, totalMatched: 1 };
		expect(projection(rogue)).toEqual(["nextOffset", "returned", "truncated"]);
		expect(
			Object.keys(rogue).filter((k) => !(COMPLETENESS_KEYS as readonly string[]).includes(k))
		).toEqual(["totalMatched"]);
	});
});

describe("负控：判据自身必须点名红（回退形态 / 恒 true / 恒 false / 字段不一致）", () => {
	it("回退形态（删 truncated + 塞回 total: 返回条数）⇒ 点名 truncated 与 total", () => {
		const reverted: Payload = { returned: 10, nextOffset: 10, total: 10 };
		const v = completenessViolations(reverted, { returned: 10, totalKnown: 100 });
		expect(v).toContain("缺 truncated");
		expect(v.filter((x) => x.startsWith("禁止字段 total"))).toHaveLength(1);
		expect(v).toHaveLength(2);
	});

	it("恒 true（总数只有 5）⇒ 点名 truncated（轴 3）", () => {
		const always: Payload = { returned: 5, truncated: true, nextOffset: 5 };
		const v = completenessViolations(always, { returned: 5, totalKnown: 5 });
		expect(v.filter((x) => x.startsWith("truncated=true ≠ 期望 false"))).toHaveLength(1);
		expect(v.length).toBeGreaterThan(0);
	});

	it("恒 false（总数 1673 只给 250）⇒ 点名 truncated（轴 1）", () => {
		const never: Payload = { returned: 250, truncated: false, nextOffset: null };
		const v = completenessViolations(never, { returned: 250, totalKnown: TOTAL });
		expect(v.filter((x) => x.startsWith("truncated=false ≠ 期望 true"))).toHaveLength(1);
	});

	it("returned 与 payload 行数不符 ⇒ 点名 returned（防「字段齐了、值在撒谎」）", () => {
		expect(
			completenessViolations({ returned: 9, truncated: true, nextOffset: 10 }, { returned: 10 })
		).toEqual(["returned=9 ≠ 10"]);
	});

	it("对照：合规响应必须是 []（防判据恒红）", () => {
		expect(
			completenessViolations(
				{ returned: 10, truncated: true, nextOffset: 10 },
				{ returned: 10, totalKnown: 100 }
			)
		).toEqual([]);
	});
});

describe("声明（机器化）：节点预算型截断面给 returned+truncated，**不给** nextOffset/total", () => {
	it("get_sub_issues 树：returned==payload 节点数、truncated:true，且 nextOffset/total 恰好 0 处", async () => {
		totalRows = TOTAL;
		const tree = await call("onedev_issue", {
			action: "get",
			ref: "demo/proj#12",
			method: "get_sub_issues",
			depth: 1,
		});
		const nodes = tree.subIssues as unknown[];
		// 熔断线 MAX_SUB_ISSUE_NODES=100：1673 个子票 ⇒ 精确停在 100。
		expect(tree.returned).toBe(100);
		expect(nodes.length).toBe(100);
		expect(tree.truncated).toBe(true);
		// 零存在性哨兵：本面是**节点预算**截断而非 offset 分页，给出这两个字段就是撒谎。
		expect("nextOffset" in tree).toBe(false);
		expect("total" in tree).toBe(false);
	});
});

describe("反向约束：getPaged 的「短页 ⇒ 停」判据必须保留（不许为了「多问一次」改成存在性探针）", () => {
	it("1673 行 / limit=250 ⇒ 恰好 3 次请求（count 100,100,50），没有第 4 次", async () => {
		totalRows = TOTAL;
		fake.requests.length = 0;
		await call("onedev_act", { action: "pulls", limit: WINDOW });
		const counts = fake.requests
			.filter((r) => r.path === "/~api/pulls")
			.map((r) => Number(r.params.get("count")));
		expect(counts).toEqual([100, 100, 50]);
	});
});
