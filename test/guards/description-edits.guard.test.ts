/**
 * 守卫：issue 正文**锚点外科编辑** `descriptionEdits`（pi-onedev#42）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这个文件（能力存在 ≠ 契约成立）
 * ---------------------------------------------------------------------------
 * #42 的契约不是"能改正文"，而是四条**可判定的严格性**：
 *   1. 每个 `oldText` 必须**恰好命中一次**：0 次 / ≥2 次 ⇒ 响亮失败 + 命中次数 +
 *      锚点候选，**且零写入**（全或无）；
 *   2. 所有 edits 对**同一份原始正文**匹配（非增量应用）⇒ 重叠可检出并拒绝；
 *   3. 原子：**一次 GET → 全或无 splice → 一次 POST**；
 *   4. 写入路径 content-type 必须是 `application/json` —— 工单记载 `text/plain`
 *      会返回 `200` 但**完全不生效**（`revCount` 纹丝不动、无任何报错）。
 *
 * 这些轴全都**无法**靠"函数签名里有这个参数"证明，也无法靠"响应里 ok:true"证明：
 * 必须穿过真实工具面（真 import `dist/index.js` → 真 `registerTool` → 真 `execute`），
 * 经真实 `OneDevClient` 打真实 HTTP（本地 mock），并把断言钉在**服务端当前存储的正文**
 * 上（逐字相等），而不是 contains / 数量。
 *
 * ## mock 的关键设计：把工单里的静默陷阱**装进夹具**
 * mock 的 `POST /issues/{id}/description` 刻意复刻那个陷阱：**content-type 不是
 * `application/json` 时返回 200 但拒绝落盘**。于是"写入路径的 content-type"不是一条
 * 靠读源码文档化的说法，而是**夹具判据**：客户端若退化回 `text/plain`，正文根本不会变，
 * 轴 7 的逐字断言当场爆红。陷阱本身也在轴 7 的正向半段被证明"确实是武装的"
 * （直接发一条 text/plain 请求 ⇒ 200 且 `stored` 未变），否则"没变"可能只是夹具不落盘。
 *
 * ## 负控反证（C2，不得只断言正向路径）
 * 轴 3 就是工单要求的负控："构造锚点出现两次的正文，断言门禁变红"——它断言的不只是
 * `code === "VALIDATION"`，还点名**命中次数 2** 与**两处命中行号**，且断言服务端正文
 * 逐字未变、`POST /description` 一次都没发生。只 `is_err()` 或只数长度都会被它挡住。
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { installBusinessEnv } from "../support/business-runtime-fixture.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);
const engine = await import(
	new URL("../../dist/issues/description-edits.js", import.meta.url).pathname
);

// ---------------------------------------------------------------------------
// 注册面夹具：真调默认导出、真收 registerTool
// ---------------------------------------------------------------------------

interface ToolDef {
	name: string;
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ type: string; text: string }] }>;
}

function loadIssueTool(): ToolDef {
	const defs: ToolDef[] = [];
	(register as (api: unknown) => void)({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	});
	const def = defs.find((d) => d.name === "onedev_issue");
	if (!def) throw new Error("onedev_issue not registered");
	return def;
}

// ---------------------------------------------------------------------------
// mock OneDev：唯一的正文真相源（POST /description 落盘，GET /issues/{id} 回读）
// ---------------------------------------------------------------------------

interface RecordedRequest {
	method: string;
	path: string;
	/** 请求的 content-type（`undefined` = 没带）。轴 7 的判据。 */
	contentType: string | undefined;
	body: string;
}

interface MockHandle {
	base: string;
	stop: () => Promise<void>;
	requests: RecordedRequest[];
	/** 服务端**当前存储**的正文（真相源）。 */
	stored: () => string;
	/** 重置请求日志（保留正文），用于"零写入"断言。 */
	reset: () => void;
}

const ISSUE_ID = 42;
const NUMBER = 12;
const PROJECT_ID = 7;
const JSON_CT = "application/json";

/** 陷阱开关：`text/plain` 的 description 写入**返回 200 但不落盘**（工单记载的真实行为）。 */
async function startMock(initialDescription: string): Promise<MockHandle> {
	let stored = initialDescription;
	const requests: RecordedRequest[] = [];

	const reply = (res: http.ServerResponse, code: number, body: unknown) => {
		res.writeHead(code, { "content-type": JSON_CT });
		res.end(JSON.stringify(body));
	};
	const readBody = (req: http.IncomingMessage, cb: (b: string) => void) => {
		let body = "";
		req.on("data", (c: Buffer) => {
			body += c.toString();
		});
		req.on("end", () => cb(body));
	};
	const wire = () => ({
		id: ISSUE_ID,
		number: NUMBER,
		title: "mock issue",
		state: "Open",
		projectId: PROJECT_ID,
		description: stored,
	});

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const record: RecordedRequest = {
			method: req.method ?? "GET",
			path: url.pathname,
			contentType: req.headers["content-type"],
			body: "",
		};
		requests.push(record);
		if (!req.headers.authorization) return reply(res, 401, { error: "unauthorized" });
		if (url.pathname === "/~api/users/me") return reply(res, 200, { id: 1, name: "alice" });
		if (url.pathname === `/~api/projects/${PROJECT_ID}`)
			return reply(res, 200, { id: PROJECT_ID, path: "demo/proj", name: "proj" });
		if (url.pathname === "/~api/issues" && req.method === "GET") return reply(res, 200, [wire()]);
		if (url.pathname === `/~api/issues/${ISSUE_ID}/fields` && req.method === "GET")
			return reply(res, 200, { Assignees: [] });
		if (url.pathname === `/~api/issues/${ISSUE_ID}/links` && req.method === "GET")
			return reply(res, 200, []);
		if (url.pathname === `/~api/issues/${ISSUE_ID}/comments` && req.method === "GET")
			return reply(res, 200, []);
		if (url.pathname === `/~api/issues/${ISSUE_ID}` && req.method === "GET")
			return reply(res, 200, wire());

		const scalar = new RegExp(`^/~api/issues/${ISSUE_ID}/(title|description)$`).exec(url.pathname);
		if (scalar && req.method === "POST") {
			readBody(req, (b) => {
				record.body = b;
				// 🔴 静默陷阱的复刻：非 application/json ⇒ 200 但**不落盘**。
				const isJson =
					(req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() === JSON_CT;
				if (scalar[1] === "description" && isJson) stored = b;
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("");
			});
			return;
		}
		return reply(res, 404, { error: "not found" });
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (addr === null || typeof addr === "string") throw new Error("mock not ready");
	return {
		base: `http://127.0.0.1:${addr.port}`,
		stop: () =>
			new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
		requests,
		stored: () => stored,
		reset: () => {
			requests.length = 0;
		},
	};
}

/** 在 mock 上跑一段工具调用；env 变量按原样恢复（不留宿主污染）。 */
async function withMock<T>(
	initialDescription: string,
	fn: (tool: ToolDef, mock: MockHandle) => Promise<T>
): Promise<T> {
	const mock = await startMock(initialDescription);
	installBusinessEnv({ server: mock.base });
	try {
		return await fn(loadIssueTool(), mock);
	} finally {
		await mock.stop();
	}
}

function parseText(res: { content: [{ text: string }] }): Record<string, unknown> {
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

function descriptionPosts(mock: MockHandle): RecordedRequest[] {
	return mock.requests.filter(
		(r) => r.method === "POST" && r.path === `/~api/issues/${ISSUE_ID}/description`
	);
}

/** 穿过工具面回读正文（action=get + verbose ⇒ wire issue 全文）。 */
async function readBackDescription(tool: ToolDef): Promise<string> {
	const payload = parseText(
		await tool.execute("read-back", { action: "get", ref: "demo/proj#12", verbose: true })
	);
	const d = payload.description;
	expect(typeof d).toBe("string");
	return d as string;
}

const DOC = [
	"## Destination",
	"",
	"旧目标：把正文改对",
	"",
	"## Notes",
	"",
	"笔记一行",
	"",
	"## Out of scope",
	"",
	"无关内容",
].join("\n");

// ---------------------------------------------------------------------------
// 轴 1：唯一锚点 ⇒ 成功 + delta；原子一次 GET / 一次 POST
// ---------------------------------------------------------------------------

describe("guard: onedev_issue update descriptionEdits 外科编辑（pi-onedev#42）", () => {
	it("轴1 · 唯一锚点 ⇒ 正文逐字等于期望、返回逐条 delta、且恰好一次 GET + 一次 POST", async () => {
		await withMock(DOC, async (tool, mock) => {
			const res = parseText(
				await tool.execute("e1", {
					action: "update",
					ref: "demo/proj#12",
					descriptionEdits: [{ oldText: "旧目标：把正文改对", newText: "新目标：已改对" }],
				})
			);
			expect(res.ok).toBe(true);
			expect(res.updated).toEqual(["description"]);

			const expected = DOC.replace("旧目标：把正文改对", "新目标：已改对");
			// 真相源：服务端存储的正文逐字相等
			expect(mock.stored()).toBe(expected);
			// 穿过工具面回读同样逐字相等
			expect(await readBackDescription(tool)).toBe(expected);
			// 原子性：一次 GET /issues/{id} → 一次 POST /description（不是 per-edit 各发一次）
			const gets = mock.requests.filter(
				(r) => r.method === "GET" && r.path === `/~api/issues/${ISSUE_ID}`
			);
			expect(gets).toHaveLength(1);
			expect(descriptionPosts(mock)).toHaveLength(1);

			const deltas = res.descriptionDeltas as Record<string, unknown>[];
			expect(deltas).toHaveLength(1);
			expect(deltas[0].anchor).toBe("旧目标：把正文改对");
			expect(deltas[0].oldLength).toBe("旧目标：把正文改对".length);
			expect(deltas[0].newLength).toBe("新目标：已改对".length);
			expect(deltas[0].deltaLength).toBe("新目标：已改对".length - "旧目标：把正文改对".length);
			expect(deltas[0].startLine).toBe(3);
		});
	});

	it("轴1b · 多条 edits 对**同一份原始正文**匹配（非增量）：第一条新文制造出第二条锚点的副本也必须成功", async () => {
		// 这是"非增量"的唯一判别式：
		//   同一份原文 ⇒ 第二条锚点定位到**原文**里的 beta（第 2 行）⇒ 结果 "beta\ngamma"
		//   增量应用   ⇒ 第一条把 alpha 改成 beta 后，正文变成 "beta\nbeta"，第二条命中 2 次 ⇒ 报错
		const ORIGINAL = "alpha\nbeta";
		await withMock(ORIGINAL, async (tool, mock) => {
			const res = parseText(
				await tool.execute("e2", {
					action: "update",
					ref: "demo/proj#12",
					descriptionEdits: [
						{ oldText: "alpha", newText: "beta" },
						{ oldText: "beta", newText: "gamma" },
					],
				})
			);
			expect(res.ok).toBe(true);
			expect(mock.stored()).toBe("beta\ngamma");
			expect(mock.stored().split("\n")[1]).toBe("gamma");
			expect(descriptionPosts(mock)).toHaveLength(1);
		});
	});

	// -----------------------------------------------------------------------
	// 轴 2：零命中 ⇒ abort 且正文未变（附最近锚点候选）
	// -----------------------------------------------------------------------

	it("轴2 · 零命中 ⇒ VALIDATION、点名命中 0 次 + 最近锚点候选，正文逐字未变、零写入", async () => {
		await withMock(DOC, async (tool, mock) => {
			const payload = parseText(
				await tool.execute("e3", {
					action: "update",
					ref: "demo/proj#12",
					// 打偏一个字符的锚点（"Notes 笔记" vs 正文里的两行分别是 "## Notes" 与 "笔记一行"）
					descriptionEdits: [{ oldText: "## Note 笔记一行", newText: "不会发生" }],
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			const message = String(payload.message);
			expect(message).toContain("命中 0 次");
			expect(message).toContain("最近锚点候选");
			// 候选必须点名正文里真实存在的最相似行（1-based 行号 + 该行原文）
			expect(message).toContain("第 7 行 «笔记一行»");
			// 全或无：正文逐字未变 + 一次 description POST 都没有
			expect(mock.stored()).toBe(DOC);
			expect(descriptionPosts(mock)).toHaveLength(0);
			expect(await readBackDescription(tool)).toBe(DOC);
		});
	});

	// -----------------------------------------------------------------------
	// 轴 3（工单要求的负控反证）：锚点出现两次 ⇒ 门禁确实变红
	// -----------------------------------------------------------------------

	it("轴3·负控 · 锚点出现两次 ⇒ VALIDATION、点名命中 2 次 + 两处命中行号，正文逐字未变", async () => {
		const DUP = [
			"## Destination",
			"",
			"本票要处理重复锚点问题",
			"",
			"## Notes",
			"",
			"又一处重复锚点问题",
			"",
			"## Out of scope",
		].join("\n");
		await withMock(DUP, async (tool, mock) => {
			mock.reset();
			const payload = parseText(
				await tool.execute("e4", {
					action: "update",
					ref: "demo/proj#12",
					descriptionEdits: [{ oldText: "重复锚点问题", newText: "已处理" }],
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			const message = String(payload.message);
			expect(message).toContain("命中 2 次");
			expect(message).toContain("命中位置");
			expect(message).toContain("第 3 行");
			expect(message).toContain("第 7 行");
			// 全或无：正文逐字未变 + 零写入
			expect(mock.stored()).toBe(DUP);
			expect(descriptionPosts(mock)).toHaveLength(0);
		});
	});

	// -----------------------------------------------------------------------
	// 轴 4：重叠 edits ⇒ 拒绝
	// -----------------------------------------------------------------------

	it("轴4 · 重叠 edits ⇒ VALIDATION 且正文逐字未变（重叠 splice 语义歧义）", async () => {
		const ORIGINAL = "abcdef";
		await withMock(ORIGINAL, async (tool, mock) => {
			const payload = parseText(
				await tool.execute("e5", {
					action: "update",
					ref: "demo/proj#12",
					descriptionEdits: [
						{ oldText: "abcd", newText: "X" },
						{ oldText: "cdef", newText: "Y" },
					],
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("重叠");
			expect(mock.stored()).toBe(ORIGINAL);
			expect(descriptionPosts(mock)).toHaveLength(0);
		});
	});

	// -----------------------------------------------------------------------
	// 轴 5：与 description（整篇）/ descriptionMode 互斥 ⇒ 零 REST
	// -----------------------------------------------------------------------

	it("轴5 · descriptionEdits + description 同传 ⇒ VALIDATION 且零 REST（不先写半篇再报错）", async () => {
		await withMock(DOC, async (tool, mock) => {
			mock.reset();
			const payload = parseText(
				await tool.execute("e6", {
					action: "update",
					ref: "demo/proj#12",
					description: "整篇覆盖",
					descriptionEdits: [{ oldText: "旧目标", newText: "新" }],
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("descriptionEdits");
			expect(mock.requests).toHaveLength(0);
			expect(mock.stored()).toBe(DOC);
		});
	});

	it("轴5b · descriptionEdits + descriptionMode 同传 ⇒ VALIDATION 且零 REST", async () => {
		await withMock(DOC, async (tool, mock) => {
			mock.reset();
			const payload = parseText(
				await tool.execute("e7", {
					action: "update",
					ref: "demo/proj#12",
					descriptionMode: "replace",
					descriptionEdits: [{ oldText: "旧目标", newText: "新" }],
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("descriptionMode");
			expect(mock.requests).toHaveLength(0);
		});
	});

	// -----------------------------------------------------------------------
	// 轴 6：形状前置校验（零 REST，不等 GET 回来才报错）
	// -----------------------------------------------------------------------

	it("轴6 · 空数组 / 空 oldText / oldText===newText ⇒ 形状前置拒绝且零 REST", async () => {
		const cases: { label: string; edits: unknown; needle: string }[] = [
			{ label: "空数组", edits: [], needle: "为空数组" },
			{
				label: "空锚点",
				edits: [{ oldText: "", newText: "x" }],
				needle: "oldText 缺失或为空字符串",
			},
			{ label: "无变化", edits: [{ oldText: "旧目标", newText: "旧目标" }], needle: "完全相同" },
			{ label: "非数组", edits: "nope", needle: "必须是数组" },
		];
		for (const c of cases) {
			await withMock(DOC, async (tool, mock) => {
				mock.reset();
				const payload = parseText(
					await tool.execute("e8", {
						action: "update",
						ref: "demo/proj#12",
						descriptionEdits: c.edits,
					})
				);
				expect(payload.status, c.label).toBe("error");
				expect(String(payload.code), c.label).toBe("VALIDATION");
				expect(String(payload.message), c.label).toContain(c.needle);
				expect(mock.requests, c.label).toHaveLength(0);
				expect(mock.stored(), c.label).toBe(DOC);
			});
		}
	});

	// -----------------------------------------------------------------------
	// 轴 7：写入路径 content-type 必须是 application/json（防静默 200 回归）
	// -----------------------------------------------------------------------

	it("轴7 · 陷阱确实武装：text/plain 的 description 写入返回 200 但不落盘", async () => {
		await withMock(DOC, async (_tool, mock) => {
			const res = await fetch(`${mock.base}/~api/issues/${ISSUE_ID}/description`, {
				method: "POST",
				headers: {
					authorization: `Basic ${Buffer.from("alice:fixture-token-0123456789").toString("base64")}`,
					"content-type": "text/plain",
				},
				body: "试图用 text/plain 改写",
			});
			expect(res.status).toBe(200);
			// 200 却毫无效果 —— 这正是工单记载的静默陷阱；夹具必须复刻它，否则轴 7 无鉴别力。
			expect(mock.stored()).toBe(DOC);
		});
	});

	it("轴7 · descriptionEdits 的写入路径 content-type === application/json 且写入真的生效", async () => {
		await withMock(DOC, async (tool, mock) => {
			mock.reset();
			const res = parseText(
				await tool.execute("e9", {
					action: "update",
					ref: "demo/proj#12",
					descriptionEdits: [{ oldText: "无关内容", newText: "删除这一行以外的都保留" }],
				})
			);
			expect(res.ok).toBe(true);
			const posts = descriptionPosts(mock);
			expect(posts).toHaveLength(1);
			// 判据直接钉在请求头上：正文写入路径必须是 application/json
			expect(posts[0].contentType?.split(";")[0]?.trim().toLowerCase()).toBe(JSON_CT);
			// 且写入真的生效（陷阱没被触发）
			expect(mock.stored()).toBe(DOC.replace("无关内容", "删除这一行以外的都保留"));
		});
	});

	it("轴7b · 非 update 动作传 descriptionEdits ⇒ VALIDATION（参数不被静默忽略，零 HTTP）", async () => {
		await withMock(DOC, async (tool, mock) => {
			mock.reset();
			const payload = parseText(
				await tool.execute("e10", {
					action: "get",
					ref: "demo/proj#12",
					descriptionEdits: [{ oldText: "旧目标", newText: "新" }],
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("descriptionEdits");
			expect(mock.requests).toHaveLength(0);
		});
	});
});

// ---------------------------------------------------------------------------
// pi-onedev#193：语义**有意变更**（exact-only → exact-first + 仅行尾空白宽容）
//
// 差值只有一条：匹配前不再要求逐字（含行尾空白）相等，未命中时允许每行行尾空白差异。
// 三条冻结不变量（重叠拒绝 / 候选行 + 1-based 行号 / 写入通道 content-type）在轴 3、4、7
// 里原样保留，本条不放松任何一条。
// ---------------------------------------------------------------------------

describe("guard: descriptionEdits 的行尾空白宽容与「别的都不放宽」（pi-onedev#193）", () => {
	it("轴8 · 行尾空白宽容：锚点少/多行尾空格都命中，且锚点外字节逐字不变、matchedBy 可见", async () => {
		const ORIGINAL = "## Destination\n\n旧目标：把正文改对   \n\n## Notes\n";
		await withMock(ORIGINAL, async (tool, mock) => {
			const res = parseText(
				await tool.execute("e11", {
					action: "update",
					ref: "demo/proj#12",
					// 锚点没有行尾空格，正文有 3 个 ⇒ 只允许这一项宽容
					descriptionEdits: [{ oldText: "旧目标：把正文改对\n", newText: "新目标：已改对\n" }],
				})
			);
			expect(res.ok, JSON.stringify(res)).toBe(true);
			expect(mock.stored()).toBe("## Destination\n\n新目标：已改对\n\n## Notes\n");
			const deltas = res.descriptionDeltas as Record<string, unknown>[];
			expect(deltas[0]?.matchedBy).toBe("trailing-whitespace");
			// 锚点外（标题行 / 空行 / Notes）逐字不变
			expect(mock.stored().startsWith("## Destination\n\n")).toBe(true);
			expect(mock.stored().endsWith("\n\n## Notes\n")).toBe(true);
		});
	});

	it("轴9 · 不做别的改写：弯引号 / 全角标点不一致 ⇒ **明确不命中**（不得静默 ASCII 化）", async () => {
		const ORIGINAL = "结论：“对”\n尾行\n";
		await withMock(ORIGINAL, async (tool, mock) => {
			mock.reset();
			const payload = parseText(
				await tool.execute("e12", {
					action: "update",
					ref: "demo/proj#12",
					descriptionEdits: [{ oldText: '结论："对"', newText: "结论：错" }],
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("命中 0 次");
			expect(mock.stored()).toBe(ORIGINAL);
			expect(descriptionPosts(mock)).toHaveLength(0);
		});
	});
});

// ---------------------------------------------------------------------------
// 引擎算法面：重叠出现计数 / 候选排序（轴 2、3 的判据基座）
// ---------------------------------------------------------------------------

describe("guard: description-edits 引擎判据（#42 算法面）", () => {
	it("matchOffsets 统计**重叠**出现：aaa 在 aaaa 里必须算 2 次（非重叠计数会静默算成 1 次）", () => {
		const hits = engine.matchOffsets("aaaa", "aaa") as number[];
		expect(hits).toEqual([0, 1]);
		// 正例（防空集恒真）：普通多命中同样必须全数列出
		expect(engine.matchOffsets("xAyBxAy", "xA")).toEqual([0, 4]);
		expect(engine.matchOffsets("abc", "zz")).toEqual([]);
	});

	it("anchorCandidates 把最相似的行排第一且行号 1-based；空文本给空集", () => {
		const doc = ["## Destination", "", "旧目标：把正文改对", "", "## Notes", "", "笔记一行"].join(
			"\n"
		);
		const top = engine.anchorCandidates(doc, "旧目标：把正文改错") as {
			line: number;
			text: string;
		}[];
		expect(top.length).toBeGreaterThan(0);
		expect(top[0].line).toBe(3);
		expect(top[0].text).toBe("旧目标：把正文改对");
		expect(engine.anchorCandidates("", "任何")).toEqual([]);
	});
});
