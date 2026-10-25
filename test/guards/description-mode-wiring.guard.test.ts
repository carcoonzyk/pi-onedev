import { readFileSync } from "node:fs";
/**
 * 守卫：`descriptionMode` 从 ops 层**接线到工具层**（pi-onedev#92；#22 交付缺口）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫
 * ---------------------------------------------------------------------------
 * `src/issues/update.ts` 里 `resolveDescriptionPayload` + `UpdateIssueInput.descriptionMode`
 * 早已实现（vNext D.4），ops 层测试也全绿（`test/transition-close-contract.test.ts`
 * 直接调 `ops.updateIssue`）。但 `src/tools/issue.ts` 的 update 分支只传
 * `{title, description}`，parameters 里**没有** descriptionMode ⇒ 能力存在、**不可达**。
 * ops 层测试绿不代表用户拿得到：这是「能力与可达性脱钩」的形态，只有**穿过工具面**
 * 的守卫才抓得到。
 *
 * 因此本守卫全部**穿过注册面**（真 import `dist/index.js`、真调默认导出、真拿
 * `registerTool` 定义、真 `execute`），经真实 `OneDevClient` 打真实 HTTP（本地 mock
 * 服务），断言落在**回读正文的逐字相等**上，而不是"字段已定义"。
 *
 * 验收轴（对工单 #92）：
 *   1. append 后回读正文 == 旧正文 + "\n\n" + 新文（精确字符串相等）
 *   2. append 但无 description ⇒ 报错，且回读正文与改动前逐字相等
 *   3. 负控：从 params 名单删掉 descriptionMode ⇒ 工具面 golden 快照守卫点名爆红
 */
import http from "node:http";
import { describe, expect, it } from "vitest";

import {
	type ToolSurfaceSnapshot,
	collectToolSurface,
	diffToolSurfaceSnapshot,
	parseGoldenSnapshot,
} from "../support/tool-surface-snapshot.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);
const ops = await import(new URL("../../dist/issues.js", import.meta.url).pathname);

// ---------------------------------------------------------------------------
// 注册面夹具：真调默认导出、真收 registerTool
// ---------------------------------------------------------------------------

interface ToolDef {
	name: string;
	parameters?: { properties?: Record<string, unknown> };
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

interface MockHandle {
	base: string;
	stop: () => Promise<void>;
	descriptionPosts: () => string[];
	storedDescription: () => string;
}

const ISSUE_ID = 42;
const NUMBER = 12;
const PROJECT_ID = 7;

async function startMock(initialDescription: string): Promise<MockHandle> {
	let stored = initialDescription;
	const posts: string[] = [];

	const reply = (res: http.ServerResponse, code: number, body: unknown) => {
		res.writeHead(code, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};
	const readBody = (req: http.IncomingMessage, cb: (b: string) => void) => {
		let body = "";
		req.on("data", (c: Buffer) => {
			body += c.toString();
		});
		req.on("end", () => cb(body));
	};

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		if (!req.headers.authorization) return reply(res, 401, { error: "unauthorized" });
		if (url.pathname === "/~api/users/me") return reply(res, 200, { id: 1, name: "alice" });
		if (url.pathname === `/~api/projects/${PROJECT_ID}`)
			return reply(res, 200, { id: PROJECT_ID, path: "demo/proj", name: "proj" });
		if (url.pathname === "/~api/issues" && req.method === "GET") {
			// 引用解析：`"Project" is "demo/proj" and "Number" is "12"`
			return reply(res, 200, [
				{
					id: ISSUE_ID,
					number: NUMBER,
					title: "mock issue",
					state: "Open",
					projectId: PROJECT_ID,
					// OneDev 的 Issue 表示自带 description；回读断言正是打在它上面。
					description: stored,
				},
			]);
		}
		if (url.pathname === `/~api/issues/${ISSUE_ID}/fields` && req.method === "GET")
			return reply(res, 200, { Assignees: [] });
		// #94 起 `verbose:true` 是 include:["all"] 的语法糖（会读评论与链接两族）；
		// 本 mock 只服务正文往返，故这两族一律回空集 —— 断言仍只落在正文逐字相等上。
		if (url.pathname === `/~api/issues/${ISSUE_ID}/links` && req.method === "GET")
			return reply(res, 200, []);
		if (url.pathname === `/~api/issues/${ISSUE_ID}/comments` && req.method === "GET")
			return reply(res, 200, []);
		if (url.pathname === `/~api/issues/${ISSUE_ID}/description` && req.method === "POST") {
			readBody(req, (b) => {
				posts.push(b);
				stored = b;
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("");
			});
			return;
		}
		if (url.pathname === `/~api/issues/${ISSUE_ID}` && req.method === "GET")
			return reply(res, 200, {
				id: ISSUE_ID,
				number: NUMBER,
				title: "mock issue",
				state: "Open",
				projectId: PROJECT_ID,
				description: stored,
			});
		return reply(res, 404, { error: "not found" });
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (addr === null || typeof addr === "string") throw new Error("mock not ready");
	return {
		base: `http://127.0.0.1:${addr.port}`,
		stop: () =>
			new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
		descriptionPosts: () => posts,
		storedDescription: () => stored,
	};
}

/** 在 mock 上跑一段工具调用；env 变量按原样恢复（不留宿主污染）。 */
async function withMock<T>(
	initialDescription: string,
	fn: (tool: ToolDef, mock: MockHandle) => Promise<T>
): Promise<T> {
	const mock = await startMock(initialDescription);
	const savedServer = process.env.PI_ONEDEV_SERVER;
	const savedToken = process.env.PI_ONEDEV_TOKEN;
	process.env.PI_ONEDEV_SERVER = mock.base;
	process.env.PI_ONEDEV_TOKEN = "mock-token-abcdef123456";
	try {
		return await fn(loadIssueTool(), mock);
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

/** 穿过工具面回读正文（action=get + verbose ⇒ wire issue 全文）。 */
async function readBackDescription(tool: ToolDef): Promise<string> {
	const payload = parseText(
		await tool.execute("read-back", { action: "get", ref: "demo/proj#12", verbose: true })
	);
	const d = payload.description;
	expect(typeof d).toBe("string");
	return d as string;
}

// ---------------------------------------------------------------------------
// 轴 1 / 轴 2：行为——append 的精确字符串语义
// ---------------------------------------------------------------------------

describe("guard: onedev_issue update descriptionMode 工具层可达（pi-onedev#92）", () => {
	it('轴1 · descriptionMode:"append" 后回读正文 == 旧正文 + "\\n\\n" + 新文（逐字相等）', async () => {
		const OLD = "旧正文第一段\n旧正文第二段";
		const NEW = "追加的新段落";
		await withMock(OLD, async (tool, mock) => {
			const res = parseText(
				await tool.execute("u1", {
					action: "update",
					ref: "demo/proj#12",
					description: NEW,
					descriptionMode: "append",
				})
			);
			expect(res.ok).toBe(true);
			expect(res.updated).toEqual(["description"]);

			// 工具层真的把 mode 透传到了 ops 层：POST 体就是拼接后的整篇
			expect(mock.descriptionPosts()).toEqual([`${OLD}\n\n${NEW}`]);
			// 服务端当前存的就是拼接结果（不靠 contains）
			expect(mock.storedDescription()).toBe(`${OLD}\n\n${NEW}`);
			// 穿过工具面回读：逐字相等
			expect(await readBackDescription(tool)).toBe(`${OLD}\n\n${NEW}`);
		});
	});

	it("轴1·负控 · 不传 descriptionMode 时仍是整篇覆盖（replace 默认不变）", async () => {
		const OLD = "旧正文第一段\n旧正文第二段";
		const NEW = "全新整篇";
		await withMock(OLD, async (tool, mock) => {
			await tool.execute("u2", { action: "update", ref: "demo/proj#12", description: NEW });
			expect(mock.descriptionPosts()).toEqual([NEW]);
			expect(await readBackDescription(tool)).toBe(NEW);
		});
	});

	it("轴2 · append 但无 description ⇒ 报错，且回读正文与改动前逐字相等", async () => {
		const OLD = "不该被碰的正文\n第二行";
		await withMock(OLD, async (tool, mock) => {
			const payload = parseText(
				await tool.execute("u3", {
					action: "update",
					ref: "demo/proj#12",
					descriptionMode: "append",
				})
			);
			expect(payload.status).toBe("error");
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("append");
			// 零写入：一次 description POST 都没有
			expect(mock.descriptionPosts()).toEqual([]);
			// 服务端与回读都逐字未变
			expect(mock.storedDescription()).toBe(OLD);
			expect(await readBackDescription(tool)).toBe(OLD);
		});
	});
});

// ---------------------------------------------------------------------------
// #42 边界：description（整篇）与 descriptionEdits（锚点外科编辑）互斥挂点
// ---------------------------------------------------------------------------

describe("guard: description 与 descriptionEdits 互斥（pi-onedev#92 ⇄ #42 挂点）", () => {
	it("同传 ⇒ VALIDATION 报错，且零 REST 调用（不会先写半篇再报错）", async () => {
		const calls: string[] = [];
		const cli = {
			get: async (p: string) => {
				calls.push(`GET ${p}`);
				return [];
			},
			post: async (p: string) => {
				calls.push(`POST ${p}`);
				return undefined;
			},
		};
		let caught: unknown;
		try {
			await ops.updateIssue(cli, "demo/proj#12", {
				description: "整篇",
				descriptionEdits: [{ anchor: "x", text: "y" }],
			});
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as { code?: string }).code).toBe("VALIDATION");
		expect(String((caught as Error).message)).toContain("descriptionEdits");
		expect(calls).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// 轴 3：负控——golden 快照守卫必须**点名** descriptionMode
// ---------------------------------------------------------------------------

const golden = parseGoldenSnapshot(
	readFileSync(new URL("../support/tool-surface-golden.json", import.meta.url), "utf8"),
	"test/support/tool-surface-golden.json"
);

describe("guard: descriptionMode 的工具面负控（pi-onedev#92 轴3）", () => {
	it("轴3 · 从真实注册面 params 名单删掉 descriptionMode ⇒ golden 差异点名 tools[0].parameters.properties.descriptionMode", async () => {
		const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
		const stripped: ToolSurfaceSnapshot = structuredClone(actual);
		const props = stripped.tools[0].parameters.properties as Record<string, unknown>;
		expect(
			Object.hasOwn(props, "descriptionMode"),
			"onedev_issue 的 params 名单里没有 descriptionMode（能力不可达）"
		).toBe(true);
		Reflect.deleteProperty(props, "descriptionMode");

		const diff = diffToolSurfaceSnapshot(stripped, golden);
		expect(diff.length, "删掉 descriptionMode 后 golden 快照竟无差异").toBeGreaterThan(0);
		expect(
			diff.some((d) => d.startsWith("tools[0].parameters.properties.descriptionMode")),
			`差异未点名 tools[0].parameters.properties.descriptionMode（实际：${JSON.stringify(diff)}）`
		).toBe(true);
	});

	it("轴3 · descriptionMode 的 schema 是 replace|append 二值枚举（不是自由字符串）", async () => {
		const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
		const prop = (actual.tools[0].parameters.properties as Record<string, unknown>)
			.descriptionMode as { anyOf?: { const?: string }[] };
		expect(Array.isArray(prop.anyOf)).toBe(true);
		expect((prop.anyOf ?? []).map((b) => b.const).sort()).toEqual(["append", "replace"]);
	});
});
