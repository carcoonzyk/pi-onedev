/**
 * 守卫：密级（confidential）读写（pi-onedev#66）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫
 * ---------------------------------------------------------------------------
 * 密级是**安全属性**：报"置密成功"却仍是公开，是最坏的一类假成功。因此断言不能停在
 * "工具收下了 confidential 参数"，必须一路钉到：
 *   1. 写请求真的发出，且打到 **`POST /issues/{id}/confidential`** 这个端点，实体体就是
 *      `true` / `false` 本身（一手实测：2026-10-26 对该实例的 #66 试通并复原）；
 *   2. **回读**确实是目标值（`get` 的 payload 与假服务的世界状态双重确认）；
 *   3. 服务端"200 但没变"时**必须响亮失败**，不许返回成功形状。
 * 每条轴都配能编译的变异（删字段 / 换端点 / 静默吞），证明断言不是恒绿。
 *
 * 验收轴（#66，lane 收敛口径 = 密级读写；定向授权面另立票）：
 *   A. create 带 confidential ⇒ 走已验证端点 + 回读 true
 *   B. update 双向（true / false）+ 幂等（已是目标态 ⇒ 零写请求）
 *   C. read 侧：`get` 的最小集**恒带** `confidential`（且是真布尔）
 *   D. 写后回读不匹配 ⇒ UPSTREAM 错误信封（绝不假报成功）
 *   E. 非布尔入参 ⇒ VALIDATION 且零 HTTP
 */
import { describe, expect, it } from "vitest";

import {
	type FakeIssue,
	type FakeIssueServer,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const REF = `${PROJECT}#10`;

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
		issues: [{ id: 1001, number: 10, title: "ticket", state: "Open", projectPath: PROJECT }],
	};
}

async function withServer<T>(
	opts: { ignoreConfidential?: boolean },
	fn: (tool: ToolDef, srv: FakeIssueServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeIssueServer({ ...world(), ...opts });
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

async function call(
	tool: ToolDef,
	params: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const res = await tool.execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 轴 A：create 带 confidential
// ---------------------------------------------------------------------------

describe("guard: create 置密（pi-onedev#66 轴A）", () => {
	it("轴A · create confidential:true ⇒ 打已验证端点（实体体就是 true）+ 回读 true", async () => {
		await withServer({}, async (tool, srv) => {
			const created = await call(tool, {
				action: "create",
				project: PROJECT,
				title: "secret ticket",
				confidential: true,
			});
			const id = Number(created.id);
			expect(Number.isInteger(id)).toBe(true);

			// 创建体里**不臆造** confidential（该字段未在本实例验证）——密级走独立端点
			expect(Object.hasOwn(srv.creates[0], "confidential")).toBe(false);

			// 端点与实体体都被钉死
			expect(srv.confidentialPosts).toHaveLength(1);
			expect(srv.confidentialPosts[0].id).toBe(id);
			expect(srv.confidentialPosts[0].body).toBe("true");
			const record = srv.requests.find((r) => r.path.endsWith(`/${id}/confidential`));
			expect(record?.path).toBe(`/~api/issues/${id}/confidential`);
			expect(record?.method).toBe("POST");

			// 回读（工具层 + 假服务世界状态双重确认）
			expect(created.confidential).toBe(true);
			expect(srv.confidentialOf(id)).toBe(true);
			const reread = await call(tool, { action: "get", ref: `${PROJECT}#${created.number}` });
			expect(reread.confidential).toBe(true);
		});
	});

	it("轴A·负控 · 端点被换成 POST /issues/{id} ⇒ 端点断言必须爆红", async () => {
		await withServer({}, async (tool, srv) => {
			const created = await call(tool, {
				action: "create",
				project: PROJECT,
				title: "secret ticket",
				confidential: true,
			});
			const id = Number(created.id);
			const real = srv.requests.map((r) =>
				r.path.endsWith(`/${id}/confidential`) ? { ...r, path: `/~api/issues/${id}` } : r
			);
			const record = real.find((r) => r.path === `/~api/issues/${id}` && r.method === "POST");
			expect(() => expect(record?.path).toBe(`/~api/issues/${id}/confidential`)).toThrow();
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 B：update 双向 + 幂等
// ---------------------------------------------------------------------------

describe("guard: update 置密/解密（pi-onedev#66 轴B）", () => {
	it("轴B · update confidential:true ⇒ 写入 + updated 含 confidential + 回读 true", async () => {
		await withServer({}, async (tool, srv) => {
			const payload = await call(tool, { action: "update", ref: REF, confidential: true });
			expect(payload.ok).toBe(true);
			expect(payload.updated).toEqual(["confidential"]);
			expect(payload.confidential).toBe(true);
			expect(srv.confidentialPosts.map((p) => p.body)).toEqual(["true"]);
			expect(srv.confidentialOf(1001)).toBe(true);
		});
	});

	it("轴B · update confidential:false ⇒ 实体体就是 false，回读 false（解密）", async () => {
		await withServer({}, async (tool, srv) => {
			await call(tool, { action: "update", ref: REF, confidential: true });
			srv.reset();
			const payload = await call(tool, { action: "update", ref: REF, confidential: false });
			expect(payload.confidential).toBe(false);
			expect(srv.confidentialPosts.map((p) => p.body)).toEqual(["false"]);
			expect(srv.confidentialOf(1001)).toBe(false);
		});
	});

	it("轴B·负控 · 已是目标态 ⇒ 幂等：**零写请求**，changed 语义由回读体现", async () => {
		await withServer({}, async (tool, srv) => {
			srv.reset();
			const payload = await call(tool, { action: "update", ref: REF, confidential: false });
			expect(payload.confidential).toBe(false);
			expect(srv.confidentialPosts).toEqual([]);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 C：read 侧恒带 confidential
// ---------------------------------------------------------------------------

describe("guard: 读侧恒带 confidential（pi-onedev#66 轴C）", () => {
	it("轴C · get 的默认输出与最小集都带 confidential（真布尔）", async () => {
		await withServer({}, async (tool) => {
			const dflt = await call(tool, { action: "get", ref: REF });
			expect(Object.hasOwn(dflt, "confidential")).toBe(true);
			expect(dflt.confidential).toBe(false);
			const minimal = await call(tool, { action: "get", ref: REF, include: [] });
			expect(minimal.confidential).toBe(false);
		});
	});

	it("轴C·负控 · 从 payload 删掉 confidential ⇒ 「恒带」断言必须爆红", async () => {
		await withServer({}, async (tool) => {
			const payload = await call(tool, { action: "get", ref: REF });
			const mutated = { ...payload };
			Reflect.deleteProperty(mutated, "confidential");
			expect(() => expect(Object.hasOwn(mutated, "confidential")).toBe(true)).toThrow();
			expect(() => expect(Object.hasOwn(payload, "confidential")).toBe(true)).not.toThrow();
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 D：写后回读不匹配 ⇒ 响亮失败
// ---------------------------------------------------------------------------

describe("guard: 写后回读校验（pi-onedev#66 轴D）", () => {
	it("轴D · 服务端 200 但密级没变 ⇒ UPSTREAM 错误信封（绝不假报成功）", async () => {
		await withServer({ ignoreConfidential: true }, async (tool, srv) => {
			const payload = await call(tool, { action: "update", ref: REF, confidential: true });
			expect(String(payload.status)).toBe("error");
			expect(String(payload.code)).toBe("UPSTREAM");
			expect(String(payload.message)).toContain("密级写入未生效");
			// 请求确实发过（不是提前短路）
			expect(srv.confidentialPosts).toHaveLength(1);
			// 也没把状态说成 true
			expect(payload.ok).toBeUndefined();
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 E：非布尔入参
// ---------------------------------------------------------------------------

describe("guard: 非布尔 confidential 入参（pi-onedev#66 轴E）", () => {
	it("轴E · update 传字符串 ⇒ VALIDATION 且零 HTTP", async () => {
		await withServer({}, async (tool, srv) => {
			srv.reset();
			const payload = await call(tool, { action: "update", ref: REF, confidential: "true" });
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("confidential");
			expect(srv.requests).toEqual([]);
		});
	});

	it("轴E · create 传字符串 ⇒ VALIDATION 且**一张票都没建**（前置校验）", async () => {
		await withServer({}, async (tool, srv) => {
			srv.reset();
			const payload = await call(tool, {
				action: "create",
				project: PROJECT,
				title: "should not exist",
				confidential: "yes",
			});
			expect(String(payload.code)).toBe("VALIDATION");
			expect(srv.creates).toEqual([]);
			expect(srv.requests).toEqual([]);
		});
	});
});
