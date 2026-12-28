/**
 * pi-onedev#265 — `onedev_build` 的 wait / cancel / rebuild 取值子形状（决议 #254/#257，框架 #252）。
 *
 * 判据全在**生产路径**上：工具注册面 `execute` → `makeClient()`（真 UDS/daemon）→ mock 上游
 * HTTP 服务器。每个用例断言 mock 实际收到的请求序列（method + path + body）与工具返回载荷，
 * 不绑内部实现、不 mock 传输。
 *
 * 覆盖 Done when 清单：
 *  - wait 终态分支（SUCCESSFUL / FAILED / CANCELLED / TIMED_OUT 都正常返回）与超时分支；
 *  - waitTimeoutSec 边界（默认 300 / 上限 1800 / 越界零 HTTP VALIDATION）；
 *  - 流在终态帧前断掉 ⇒ UPSTREAM；
 *  - wait 与 buildLogs 互斥、多形状同传 ⇒ 零 HTTP VALIDATION；
 *  - rebuild 路径（POST /job-runs/rebuild）与 reason 默认 `agent rebuild`；
 *  - cancel 已结束（canceled:false + status，零 DELETE）vs 未结束（DELETE + canceled:true）；
 *  - 既有形状（列表 / 单条 / 日志）不回归。
 */
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { installBusinessEnv, stopServer } from "./support/business-runtime-fixture.js";
import { collectToolExecutors } from "./support/tool-surface-snapshot.js";

const executors = await collectToolExecutors(new URL("../dist/index.js", import.meta.url).href);
const buildsOps = (await import(new URL("../dist/builds.js", import.meta.url).href)) as {
	WAIT_TIMEOUT_DEFAULT_SEC?: number;
	WAIT_TIMEOUT_MAX_SEC?: number;
	REBUILD_DEFAULT_REASON?: string;
};

/** Frame builders mirroring BuildLogStreamResource#writeInt/writeStatus/writeEntry. */
function frame(payload: Buffer | string): Buffer {
	const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
	const head = Buffer.alloc(4);
	head.writeInt32BE(body.length, 0);
	return Buffer.concat([head, body]);
}
function statusFrame(name: string): Buffer {
	const body = Buffer.from(name, "utf8");
	const head = Buffer.alloc(4);
	head.writeInt32BE(-body.length, 0);
	return Buffer.concat([head, body]);
}
function entryFrame(text: string): Buffer {
	return frame(JSON.stringify({ date: "09:30:01", messages: [{ style: "", text }] }));
}

interface Recorded {
	method: string;
	path: string;
	body?: unknown;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, rec: Recorded) => void;

interface World {
	base: string;
	requests: Recorded[];
	reset(): void;
	stop(): Promise<void>;
}

const worlds: World[] = [];

afterEach(async () => {
	for (const world of worlds.splice(0)) await world.stop();
});

async function startWorld(handler: Handler): Promise<World> {
	const requests: Recorded[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const rec: Recorded = {
				method: req.method ?? "",
				path: new URL(req.url ?? "/", "http://mock").pathname,
				...(raw.length > 0 ? { body: JSON.parse(raw) as unknown } : {}),
			};
			requests.push(rec);
			handler(req, res, rec);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (addr === null || typeof addr === "string") throw new Error("mock not ready");
	const base = `http://127.0.0.1:${String(addr.port)}`;
	installBusinessEnv({ server: base });
	const world: World = {
		base,
		requests,
		reset() {
			requests.length = 0;
		},
		async stop() {
			await stopServer(server);
		},
	};
	worlds.push(world);
	return world;
}

interface ToolResult {
	payload: Record<string, unknown>;
	text: string;
}

async function callBuild(params: Record<string, unknown>): Promise<ToolResult> {
	const execute = executors.get("onedev_build");
	if (execute === undefined) throw new Error("注册面缺少 onedev_build");
	const res = await execute("build-shape-test", params);
	const text = res.content[0]?.text ?? "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = { text };
	}
	return { payload: parsed as Record<string, unknown>, text };
}

function jsonBody(res: http.ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

function streamingTerminal(status: string): Handler {
	return (_req, res) => {
		res.writeHead(200, { "content-type": "application/octet-stream" });
		res.end(Buffer.concat([statusFrame("RUNNING"), entryFrame("step"), statusFrame(status)]));
	};
}

describe("#265 wait：终态帧正常返回 {status,timedOut,waitedSec}（不内嵌日志）", () => {
	for (const terminal of ["SUCCESSFUL", "FAILED", "CANCELLED", "TIMED_OUT"]) {
		it(`终态 ${terminal} ⇒ 正常返回且只请求流式日志端点一次`, async () => {
			const world = await startWorld(streamingTerminal(terminal));
			const { payload, text } = await callBuild({ buildId: 42, wait: true });
			expect(text, `wait 返回了错误信封：${text}`).not.toContain('"status": "error"');
			expect(Object.keys(payload).sort()).toEqual(["status", "timedOut", "waitedSec"]);
			expect(payload.status).toBe(terminal);
			expect(payload.timedOut).toBe(false);
			expect(typeof payload.waitedSec).toBe("number");
			expect(payload.waitedSec as number).toBeGreaterThanOrEqual(0);
			expect(payload.waitedSec as number).toBeLessThan(5);
			expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
				"GET /~api/streaming/build-logs/42",
			]);
		});
	}
});

describe("#265 wait：超时是正常返回（timedOut:true）而不是错误", () => {
	it("流保持打开 ⇒ 到 waitTimeoutSec 中止流请求，回读 /builds/{id} 求当前 status", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.path === "/~api/streaming/build-logs/42") {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.write(statusFrame("RUNNING"));
				// 故意不 end：模拟 running 构建的阻塞流（keepalive 帧也可省略，连接保持打开即可）。
				const timer = setInterval(() => res.write(Buffer.alloc(4)), 200);
				res.on("close", () => clearInterval(timer));
				return;
			}
			if (rec.path === "/~api/builds/42") {
				jsonBody(res, 200, { id: 42, number: 7, status: "RUNNING" });
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});

		const started = Date.now();
		const { payload, text } = await callBuild({ buildId: 42, wait: true, waitTimeoutSec: 1 });
		const elapsedMs = Date.now() - started;
		expect(text, `wait 超时返回了错误信封：${text}`).not.toContain('"status": "error"');
		expect(payload.timedOut).toBe(true);
		expect(payload.status).toBe("RUNNING");
		expect(payload.waitedSec as number).toBeGreaterThanOrEqual(1);
		expect(elapsedMs).toBeLessThan(10_000);
		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /~api/streaming/build-logs/42",
			"GET /~api/builds/42",
		]);
	});
});

describe("#265 wait：>8MiB 日志流只取 status 帧（不整包缓冲/不读日志正文）", () => {
	it("8.6MiB 日志条目 + 终态 SUCCESSFUL ⇒ 正常返回且不触 UDS 8MiB 二进制上限", async () => {
		const bigEntry = JSON.stringify({
			date: "09:30:01",
			messages: [{ style: "", text: "x".repeat(8_600_000) }],
		});
		const world = await startWorld((_req, res, rec) => {
			if (rec.path === "/~api/streaming/build-logs/44") {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.write(statusFrame("RUNNING"));
				res.write(entryFrame(bigEntry));
				res.end(statusFrame("SUCCESSFUL"));
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});
		const started = Date.now();
		const { payload, text } = await callBuild({ buildId: 44, wait: true });
		expect(text, `>8MiB 日志导致 wait 失败：${text}`).not.toContain('"status": "error"');
		expect(payload.status).toBe("SUCCESSFUL");
		expect(payload.timedOut).toBe(false);
		expect(Date.now() - started).toBeLessThan(8_000);
		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /~api/streaming/build-logs/44",
		]);
	});

	it("终态帧先到 ⇒ 立即返回（不等流关闭、不继续读后续日志）", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.path === "/~api/streaming/build-logs/45") {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.write(statusFrame("SUCCESSFUL"));
				// 故意不 end：等待流关闭的实现会一直挂到 waitTimeoutSec（默认 300s）。
				const timer = setInterval(() => {
					if (res.destroyed) clearInterval(timer);
					else res.write(Buffer.alloc(4));
				}, 200);
				res.on("close", () => clearInterval(timer));
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});
		const started = Date.now();
		const { payload, text } = await callBuild({ buildId: 45, wait: true });
		expect(text, `终态帧先到时 wait 失败：${text}`).not.toContain('"status": "error"');
		expect(payload.status).toBe("SUCCESSFUL");
		expect(payload.timedOut).toBe(false);
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /~api/streaming/build-logs/45",
		]);
	});
});

describe("#265 wait：流断（终态帧前结束）⇒ UPSTREAM", () => {
	it("流只送达非终态帧就结束 ⇒ 错误信封 code=UPSTREAM", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.path === "/~api/streaming/build-logs/42") {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.end(statusFrame("RUNNING"));
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});
		const { payload, text } = await callBuild({ buildId: 42, wait: true });
		expect(payload.status, `不是错误信封：${text}`).toBe("error");
		expect(payload.code).toBe("UPSTREAM");
		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /~api/streaming/build-logs/42",
		]);
	});

	it("流在截断帧处结束且没有终态状态 ⇒ UPSTREAM", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.path === "/~api/streaming/build-logs/43") {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				const truncated = Buffer.alloc(4);
				truncated.writeInt32BE(500, 0);
				res.end(Buffer.concat([statusFrame("RUNNING"), truncated]));
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});
		const { payload, text } = await callBuild({ buildId: 43, wait: true });
		expect(payload.status, `不是错误信封：${text}`).toBe("error");
		expect(payload.code).toBe("UPSTREAM");
		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /~api/streaming/build-logs/43",
		]);
	});
});

describe("#265 waitTimeoutSec 边界：默认 300 / 上限 1800 / 越界零 HTTP VALIDATION", () => {
	it("导出的边界常量：默认 300、上限 1800", () => {
		expect(buildsOps.WAIT_TIMEOUT_DEFAULT_SEC).toBe(300);
		expect(buildsOps.WAIT_TIMEOUT_MAX_SEC).toBe(1800);
		expect(buildsOps.REBUILD_DEFAULT_REASON).toBe("agent rebuild");
	});

	for (const bad of [0, -1, 1801, 1.5, 999999]) {
		it(`waitTimeoutSec=${String(bad)} ⇒ 零 HTTP VALIDATION 点名越界范围`, async () => {
			const world = await startWorld(streamingTerminal("SUCCESSFUL"));
			const { payload, text } = await callBuild({
				buildId: 42,
				wait: true,
				waitTimeoutSec: bad,
			});
			expect(payload.status, `未拒绝越界值：${text}`).toBe("error");
			expect(payload.code).toBe("VALIDATION");
			const message = String(payload.message ?? "");
			expect(message).toContain("waitTimeoutSec");
			expect(message).toContain("1..1800");
			expect(world.requests, "越界值不得发出任何上游请求").toEqual([]);
		});
	}

	it("waitTimeoutSec=1800（上限内）不被拒绝：正常发出流请求并返回终态", async () => {
		const world = await startWorld(streamingTerminal("SUCCESSFUL"));
		const { payload } = await callBuild({ buildId: 42, wait: true, waitTimeoutSec: 1800 });
		expect(payload.status).toBe("SUCCESSFUL");
		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /~api/streaming/build-logs/42",
		]);
	});

	it("未传 waitTimeoutSec 时走默认值 300 而非被拒（无 VALIDATION）", async () => {
		const world = await startWorld(streamingTerminal("SUCCESSFUL"));
		const { payload } = await callBuild({ buildId: 42, wait: true });
		expect(payload.status).toBe("SUCCESSFUL");
		expect(payload.timedOut).toBe(false);
		expect(world.requests.length).toBe(1);
	});
});

describe("#265 多形状互斥 ⇒ 零 HTTP VALIDATION（点名冲突键）", () => {
	const conflicts: Array<{ params: Record<string, unknown>; keys: string[] }> = [
		{ params: { buildId: 42, wait: true, buildLogs: true }, keys: ["wait", "buildLogs"] },
		{ params: { buildId: 42, rebuild: true, cancel: true }, keys: ["rebuild", "cancel"] },
		{ params: { buildId: 42, wait: true, cancel: true }, keys: ["wait", "cancel"] },
		{ params: { buildId: 42, cancel: true, buildLogs: true }, keys: ["cancel", "buildLogs"] },
		{
			params: { buildId: 42, wait: true, rebuild: true, cancel: true },
			keys: ["wait", "rebuild", "cancel"],
		},
	];
	for (const c of conflicts) {
		it(`${c.keys.join(" + ")} 同传 ⇒ VALIDATION 零 HTTP`, async () => {
			const world = await startWorld(streamingTerminal("SUCCESSFUL"));
			const { payload, text } = await callBuild(c.params);
			expect(payload.status, `未拒绝混形：${text}`).toBe("error");
			expect(payload.code).toBe("VALIDATION");
			const message = String(payload.message ?? "");
			expect(message).toContain("互斥");
			for (const key of c.keys) expect(message, `未点名 ${key}：${message}`).toContain(key);
			expect(world.requests, "混形调用不得发出任何上游请求").toEqual([]);
		});
	}

	for (const shape of ["wait", "cancel", "rebuild"] as const) {
		it(`${shape}:true 缺 buildId ⇒ 零 HTTP VALIDATION`, async () => {
			const world = await startWorld(streamingTerminal("SUCCESSFUL"));
			const { payload, text } = await callBuild({ [shape]: true });
			expect(payload.status, `未拒绝缺 buildId：${text}`).toBe("error");
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.message ?? "")).toContain("必须配合 buildId");
			expect(world.requests).toEqual([]);
		});
	}

	it("waitTimeoutSec 脱离 wait:true ⇒ 零 HTTP VALIDATION（不静默忽略）", async () => {
		const world = await startWorld(streamingTerminal("SUCCESSFUL"));
		const { payload, text } = await callBuild({ buildId: 42, waitTimeoutSec: 10 });
		expect(payload.status, `未拒绝孤立 waitTimeoutSec：${text}`).toBe("error");
		expect(payload.code).toBe("VALIDATION");
		expect(String(payload.message ?? "")).toContain("只用于 wait:true");
		expect(world.requests).toEqual([]);
	});

	it("reason 脱离 rebuild:true ⇒ 零 HTTP VALIDATION（不静默忽略）", async () => {
		const world = await startWorld(streamingTerminal("SUCCESSFUL"));
		const { payload, text } = await callBuild({ buildId: 42, reason: "x" });
		expect(payload.status, `未拒绝孤立 reason：${text}`).toBe("error");
		expect(payload.code).toBe("VALIDATION");
		expect(String(payload.message ?? "")).toContain("只用于 rebuild:true");
		expect(world.requests).toEqual([]);
	});
});

describe("#250 返工：列表键 query/limit 与任何非列表形状互斥 ⇒ 零 HTTP VALIDATION（点名冲突键）", () => {
	const nonListShapes: Array<{ name: string; extra: Record<string, unknown> }> = [
		{ name: "wait", extra: { wait: true } },
		{ name: "cancel", extra: { cancel: true } },
		{ name: "rebuild", extra: { rebuild: true } },
		{ name: "buildLogs", extra: { buildLogs: true } },
	];
	for (const shape of nonListShapes) {
		for (const listKey of ["query", "limit"] as const) {
			const listValue = listKey === "query" ? "foo" : 5;
			it(`${shape.name} + ${listKey} ⇒ VALIDATION 点名 ${shape.name} 与 ${listKey}，零 HTTP`, async () => {
				const world = await startWorld(streamingTerminal("SUCCESSFUL"));
				const { payload, text } = await callBuild({
					buildId: 42,
					...shape.extra,
					[listKey]: listValue,
				});
				expect(payload.status, `未拒绝 ${shape.name}+${listKey}：${text}`).toBe("error");
				expect(payload.code).toBe("VALIDATION");
				const message = String(payload.message ?? "");
				expect(message, `未点名 ${shape.name}：${message}`).toContain(shape.name);
				expect(message, `未点名 ${listKey}：${message}`).toContain(listKey);
				expect(world.requests, "混形调用不得发出任何上游请求").toEqual([]);
			});
		}
	}

	it("wait + query + limit 同传 ⇒ 零 HTTP VALIDATION 同时点名形状与两个列表键", async () => {
		const world = await startWorld(streamingTerminal("SUCCESSFUL"));
		const { payload, text } = await callBuild({
			buildId: 42,
			wait: true,
			query: "foo",
			limit: 5,
		});
		expect(payload.status, `未拒绝 wait+query+limit：${text}`).toBe("error");
		expect(payload.code).toBe("VALIDATION");
		const message = String(payload.message ?? "");
		for (const key of ["wait", "query", "limit"]) {
			expect(message, `未点名 ${key}：${message}`).toContain(key);
		}
		expect(world.requests).toEqual([]);
	});

	for (const listKey of ["query", "limit"] as const) {
		const listValue = listKey === "query" ? "foo" : 5;
		it(`buildId 单条 + ${listKey} ⇒ 零 HTTP VALIDATION（列表键只用于列表）`, async () => {
			const world = await startWorld(streamingTerminal("SUCCESSFUL"));
			const { payload, text } = await callBuild({ buildId: 42, [listKey]: listValue });
			expect(payload.status, `未拒绝 buildId+${listKey}：${text}`).toBe("error");
			expect(payload.code).toBe("VALIDATION");
			const message = String(payload.message ?? "");
			expect(message, `未点名 buildId：${message}`).toContain("buildId");
			expect(message, `未点名 ${listKey}：${message}`).toContain(listKey);
			expect(world.requests).toEqual([]);
		});
	}

	it("列表形态（query + limit）照常请求 GET /builds 且不被拒", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.method === "GET" && rec.path === "/~api/builds") {
				jsonBody(res, 200, []);
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});
		const { payload, text } = await callBuild({ query: "foo", limit: 5 });
		expect(payload.status, `列表+query/limit 被误拒：${text}`).not.toBe("error");
		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /~api/builds"]);
	});
});

describe("#265 rebuild：POST /job-runs/rebuild 原地重跑，reason 默认 agent rebuild", () => {
	it("默认 reason=agent rebuild，返回 {buildId}", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.method === "POST" && rec.path === "/~api/job-runs/rebuild") {
				res.writeHead(200);
				res.end();
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});
		const { payload, text } = await callBuild({ buildId: 42, rebuild: true });
		expect(payload.status, `rebuild 返回错误信封：${text}`).not.toBe("error");
		expect(payload).toEqual({ buildId: 42 });
		expect(world.requests).toEqual([
			{
				method: "POST",
				path: "/~api/job-runs/rebuild",
				body: { buildId: 42, reason: "agent rebuild" },
			},
		]);
	});

	it("显式 reason 覆盖默认值", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.method === "POST" && rec.path === "/~api/job-runs/rebuild") {
				res.writeHead(200);
				res.end();
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});
		const { payload, text } = await callBuild({
			buildId: 42,
			rebuild: true,
			reason: "flaky test retry",
		});
		expect(payload.status, `rebuild 返回错误信封：${text}`).not.toBe("error");
		expect(payload).toEqual({ buildId: 42 });
		expect(world.requests).toEqual([
			{
				method: "POST",
				path: "/~api/job-runs/rebuild",
				body: { buildId: 42, reason: "flaky test retry" },
			},
		]);
	});
});

describe("#265 cancel：先 GET /builds/{id} 判 finished（不做 cancel-before-run）", () => {
	it("已结束构建 ⇒ canceled:false + status，零 DELETE", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.method === "GET" && rec.path === "/~api/builds/42") {
				jsonBody(res, 200, { id: 42, number: 7, status: "SUCCESSFUL" });
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});
		const { payload, text } = await callBuild({ buildId: 42, cancel: true });
		expect(payload.status, `cancel 返回错误信封：${text}`).not.toBe("error");
		expect(payload).toEqual({ canceled: false, status: "SUCCESSFUL" });
		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /~api/builds/42"]);
	});

	it("未结束构建 ⇒ DELETE /job-runs/{buildId} 后 canceled:true（异步）", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.method === "GET" && rec.path === "/~api/builds/42") {
				jsonBody(res, 200, { id: 42, number: 7, status: "RUNNING" });
				return;
			}
			if (rec.method === "DELETE" && rec.path === "/~api/job-runs/42") {
				res.writeHead(200);
				res.end();
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});
		const { payload, text } = await callBuild({ buildId: 42, cancel: true });
		expect(payload.status, `cancel 返回错误信封：${text}`).not.toBe("error");
		expect(payload).toEqual({ canceled: true });
		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /~api/builds/42",
			"DELETE /~api/job-runs/42",
		]);
	});
});

describe("#265 既有形状不回归（空调用=列表、buildId=单条、buildId+buildLogs=日志）", () => {
	it("{} ⇒ GET /builds，{buildId} ⇒ GET /builds/{id}，{buildId,buildLogs} ⇒ GET streaming", async () => {
		const world = await startWorld((_req, res, rec) => {
			if (rec.method === "GET" && rec.path === "/~api/builds") {
				jsonBody(res, 200, []);
				return;
			}
			if (rec.method === "GET" && rec.path === "/~api/builds/42") {
				jsonBody(res, 200, { id: 42, number: 7, status: "SUCCESSFUL" });
				return;
			}
			if (rec.method === "GET" && rec.path === "/~api/streaming/build-logs/42") {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.end(Buffer.concat([statusFrame("SUCCESSFUL"), entryFrame("compile ok")]));
				return;
			}
			jsonBody(res, 404, { error: "unmocked" });
		});

		const list = await callBuild({ limit: 1 });
		expect(list.payload.status).not.toBe("error");
		const got = await callBuild({ buildId: 42 });
		expect(got.payload.status).not.toBe("error");
		const logs = await callBuild({ buildId: 42, buildLogs: true });
		expect(logs.text).toContain("[status: SUCCESSFUL]");
		expect(logs.text).toContain("compile ok");

		expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /~api/builds",
			"GET /~api/builds/42",
			"GET /~api/streaming/build-logs/42",
		]);
	});
});
