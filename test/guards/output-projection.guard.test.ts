/**
 * 守卫：`get` 输出的 `include` / `exclude` 字段族裁剪（pi-onedev#94）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫
 * ---------------------------------------------------------------------------
 * 旧的 `verbose` 是**全有或全无**：`false` 读不到正文（读地图读不到内容），`true` 把
 * 40+ 个 wire 字段（uuid / numberScopeId / movedToId / 12 个计数…）一起倒进上下文。
 * 这类"档位"最容易退化成一个**看起来能裁剪、实际只看长度**的壳：因此本守卫的断言
 * 一律落在**具体 key 的存在性与 key 集合精确相等**上，并逐轴配**能编译的破坏性变异**
 * （把被裁掉的 key 塞回去 / 增加一个最小集外的 key），证明断言不是恒绿。
 *
 * 全部断言穿过工具注册面（真 import dist、真 execute、真 HTTP）。
 *
 * 验收轴（#94）：
 *   1. `include:["description"]` 回正文，且 uuid / numberScopeId **key 不存在**
 *   2. `include:[]` 的 key 集合**精确等于** `MINIMAL_KEYS`
 *   3. `exclude:["counts"]` 后 12 个计数全消失，其余字段逐 key 相等
 *   4. 未知 include 值 ⇒ 报错文案含合法值枚举（且零 HTTP）
 */
import { describe, expect, it } from "vitest";

import { COUNT_KEYS, FAMILIES, MINIMAL_KEYS } from "../../dist/issues/project.js";
import {
	type FakeIssue,
	type FakeIssueServer,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const REF = `${PROJECT}#11`;
const BODY = "# 三层标题\n\n正文第一段：约束是**契约**。\n";

/** wire 上**不应存在于任何输出档位**的内部字段（#94 的裁剪对象）。 */
const FORBIDDEN_KEYS = ["uuid", "numberScopeId", "movedToId"];

const COUNTS: Record<string, number> = Object.fromEntries(COUNT_KEYS.map((k, idx) => [k, idx + 1]));

interface ToolDef {
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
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
	const def = defs.find((d) => d.name === "onedev_issue") as ToolDef | undefined;
	if (!def) throw new Error("onedev_issue not registered");
	return def;
}

function world(): { issues: FakeIssue[] } {
	return {
		issues: [
			{
				id: 1001,
				number: 10,
				title: "map",
				state: "Open",
				projectPath: PROJECT,
			},
			{
				id: 1002,
				number: 11,
				title: "child",
				state: "Open",
				projectPath: PROJECT,
				description: BODY,
				counts: COUNTS,
				extra: {
					uuid: "72f17077-4ec1-4dff-af1b-ad1573fdd7da",
					numberScopeId: 11,
					movedToId: null,
				},
				comments: [{ id: 9001, content: "c1" }],
			},
		],
		links: [{ id: 1, sourceId: 1001, targetId: 1002, specId: 1 }],
	};
}

async function withServer<T>(fn: (tool: ToolDef, srv: FakeIssueServer) => Promise<T>): Promise<T> {
	const srv = await startFakeIssueServer(world());
	const saved = { server: process.env.PI_ONEDEV_SERVER, token: process.env.PI_ONEDEV_TOKEN };
	process.env.PI_ONEDEV_SERVER = srv.base;
	process.env.PI_ONEDEV_TOKEN = "fixture-token-0123456789";
	try {
		return await fn(loadIssueTool(), srv);
	} finally {
		await srv.stop();
		if (saved.server === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
		else process.env.PI_ONEDEV_SERVER = saved.server;
		if (saved.token === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
		else process.env.PI_ONEDEV_TOKEN = saved.token;
	}
}

async function get(
	tool: ToolDef,
	params: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const res = await tool.execute("t", { action: "get", ref: REF, ...params });
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

const sortedKeys = (o: Record<string, unknown>): string[] => Object.keys(o).sort();

/** 变异（能编译）：把被裁掉的 key 塞回 payload —— "看起来裁剪了"的退化形态。 */
function reinsert(payload: Record<string, unknown>, key: string, value: unknown) {
	return { ...payload, [key]: value };
}

// ---------------------------------------------------------------------------
// 轴 1：include:["description"] 只多正文，不夹带 wire 内部字段
// ---------------------------------------------------------------------------

describe("guard: include 裁剪（pi-onedev#94 轴1）", () => {
	it("轴1 · include:[description] 回正文，且 uuid / numberScopeId 这两个 key **不存在**", async () => {
		await withServer(async (tool) => {
			const payload = await get(tool, { include: ["description"] });
			expect(payload.description).toBe(BODY);
			// 负控口径：断言"key 不存在"，**不是**“length 变小”
			for (const key of ["uuid", "numberScopeId"])
				expect(
					Object.hasOwn(payload, key),
					`${key} 不得出现在 include:[description] 的输出里（实际 keys=${sortedKeys(payload).join(",")}）`
				).toBe(false);
			// 同一次调用里 counts 也没被带出来（白名单就是白名单）
			for (const key of COUNT_KEYS) expect(Object.hasOwn(payload, key)).toBe(false);
		});
	});

	it("轴1·负控 · 把 uuid 塞回 payload ⇒ 「key 不存在」断言必须爆红", async () => {
		await withServer(async (tool) => {
			const payload = await get(tool, { include: ["description"] });
			const mutated = reinsert(payload, "uuid", "72f17077-4ec1-4dff-af1b-ad1573fdd7da");
			expect(() => expect(Object.hasOwn(mutated, "uuid")).toBe(false)).toThrow();
			// 同一断言对真 payload 通过 —— 不是"永远抛错"的假守卫
			expect(() => expect(Object.hasOwn(payload, "uuid")).toBe(false)).not.toThrow();
		});
	});

	it("轴1 · 全域扫描：任意 include 组合都不泄漏 wire 内部字段（128 组合全扫）", async () => {
		await withServer(async (tool) => {
			const leaks: string[] = [];
			for (let mask = 0; mask < 2 ** FAMILIES.length; mask += 1) {
				const include = FAMILIES.filter((_, idx) => (mask & (1 << idx)) !== 0);
				const payload = await get(tool, { include });
				for (const key of FORBIDDEN_KEYS)
					if (Object.hasOwn(payload, key))
						leaks.push(`include=${JSON.stringify(include)} → ${key}`);
			}
			expect(leaks).toEqual([]);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 2：include:[] 的最小集精确等于 MINIMAL_KEYS
// ---------------------------------------------------------------------------

describe("guard: include:[] 最小集（pi-onedev#94 轴2）", () => {
	it("轴2 · include:[] 的 key 集合**精确等于** MINIMAL_KEYS（防漂移）", async () => {
		await withServer(async (tool) => {
			const payload = await get(tool, { include: [] });
			expect(sortedKeys(payload)).toEqual([...MINIMAL_KEYS].sort());
		});
	});

	it("轴2·负控 · 往最小集塞一个额外 key ⇒ 精确相等断言必须爆红（不是只比条数）", async () => {
		await withServer(async (tool) => {
			const payload = await get(tool, { include: [] });
			const mutated = reinsert(payload, "description", "偷渡的正文");
			expect(() => expect(sortedKeys(mutated)).toEqual([...MINIMAL_KEYS].sort())).toThrow();
		});
	});

	it("轴2 · MINIMAL_KEYS 本身是哨兵：非空、无重复、含 #90 的拓扑三键", () => {
		expect(MINIMAL_KEYS.length).toBeGreaterThan(0);
		expect(new Set(MINIMAL_KEYS).size).toBe(MINIMAL_KEYS.length);
		for (const key of ["ref", "number", "id", "has_parent", "has_children", "sub_issues_summary"])
			expect(MINIMAL_KEYS).toContain(key);
	});
});

// ---------------------------------------------------------------------------
// 轴 3：exclude 在默认集上减
// ---------------------------------------------------------------------------

describe("guard: exclude 在默认集上减（pi-onedev#94 轴3）", () => {
	it("轴3 · exclude:[counts] 后 12 个计数全消失，其余字段逐 key 相等", async () => {
		await withServer(async (tool) => {
			const base = await get(tool, {});
			expect(COUNT_KEYS).toHaveLength(12);
			// 默认集里这些计数确实在（否则"减掉"是空操作，断言没有鉴别力）
			for (const key of COUNT_KEYS) expect(base[key]).toBe(COUNTS[key]);

			const trimmed = await get(tool, { exclude: ["counts"] });
			for (const key of COUNT_KEYS) expect(Object.hasOwn(trimmed, key)).toBe(false);

			const baseRest = Object.fromEntries(
				Object.entries(base).filter(([k]) => !(COUNT_KEYS as readonly string[]).includes(k))
			);
			expect(trimmed).toEqual(baseRest);
		});
	});

	it("轴3·负控 · exclude 后残留一个计数 ⇒ 逐 key 相等断言必须爆红", async () => {
		await withServer(async (tool) => {
			const base = await get(tool, {});
			const baseRest = Object.fromEntries(
				Object.entries(base).filter(([k]) => !(COUNT_KEYS as readonly string[]).includes(k))
			);
			const leaked = reinsert(baseRest, COUNT_KEYS[0], 1);
			expect(() => expect(leaked).toEqual(baseRest)).toThrow();
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 4：未知值响亮报错 + 互斥组合
// ---------------------------------------------------------------------------

describe("guard: include/exclude 入参校验（pi-onedev#94 轴4）", () => {
	it("轴4 · 未知 include 值 ⇒ VALIDATION，报错文案含合法值枚举，且零 HTTP", async () => {
		await withServer(async (tool, srv) => {
			srv.reset();
			const payload = await get(tool, { include: ["bogus"] });
			expect(String(payload.code)).toBe("VALIDATION");
			const msg = String(payload.message);
			for (const family of FAMILIES) expect(msg).toContain(family);
			expect(msg).toContain("all");
			expect(srv.requests).toEqual([]);
		});
	});

	it("轴4 · 未知 exclude 值同样响亮报错（不静默忽略）", async () => {
		await withServer(async (tool, srv) => {
			srv.reset();
			const payload = await get(tool, { exclude: ["nope"] });
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("nope");
			expect(srv.requests).toEqual([]);
		});
	});

	it("轴4 · include + exclude 同传 ⇒ VALIDATION（一个参数槽一个真相源）", async () => {
		await withServer(async (tool, srv) => {
			srv.reset();
			const payload = await get(tool, { include: ["description"], exclude: ["fields"] });
			expect(String(payload.code)).toBe("VALIDATION");
			expect(srv.requests).toEqual([]);
		});
	});

	it('轴4 · verbose 是 include:["all"] 的语法糖：两者输出**逐字段相等**', async () => {
		await withServer(async (tool) => {
			const viaVerbose = await get(tool, { verbose: true });
			const viaAll = await get(tool, { include: ["all"] });
			expect(viaVerbose).toEqual(viaAll);
			// "all" 就是全部字段族：每个族的标志 key 都在
			expect(viaAll.description).toBe(BODY);
			expect(viaAll).toHaveProperty("fields");
			expect(viaAll).toHaveProperty("links");
			expect(viaAll).toHaveProperty("comments");
			expect(viaAll).toHaveProperty("sub_issues_tree");
			expect(viaAll).toHaveProperty("hygiene");
			expect(viaAll[COUNT_KEYS[0]]).toBe(COUNTS[COUNT_KEYS[0]]);
		});
	});

	it("轴4 · verbose 与 include 同传 ⇒ VALIDATION（不得两套实现）", async () => {
		await withServer(async (tool, srv) => {
			srv.reset();
			const payload = await get(tool, { verbose: true, include: ["fields"] });
			expect(String(payload.code)).toBe("VALIDATION");
			expect(srv.requests).toEqual([]);
		});
	});
});
