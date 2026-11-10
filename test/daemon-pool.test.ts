/**
 * 每代 scoped 连接池的行为守卫（pi-onedev#174；裁决 A + 决议 #168 §3/§4）。
 *
 * 判据全部打在**真实本地 HTTP 服务器**上（不是替身 handler 的自述）：
 *   - 真实 TCP：\`server.on("connection")\` 计数 ⇒ 「64 并发 = 恰 16 条连接」是观测事实；
 *   - 真实背压：gated 响应下的 active/queued 是池自己报的数字，且被拒绝的请求**从不到达上游**；
 *   - 真重试：上游收到的次数就是尝试次数（写请求恒 1，GET 有界）；
 *   - 真代理：本地 forward proxy 收到的绝对 URI 就是"走了代理"的证据。
 */
import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type PoolOptions, createPool } from "../src/daemon/pool.js";
import type { HttpTransport } from "../src/runtime/transport.js";
import { attemptsOf } from "../src/runtime/transport.js";

// ---------------------------------------------------------------------------
// 真实服务器夹具
// ---------------------------------------------------------------------------
interface Wire {
	base: string;
	paths: string[];
	accepts: number;
	/** 服务器侧观测到的最大并发（同一时刻已收到、未回完的请求数）。 */
	maxConcurrent: number;
	close(): Promise<void>;
	openConnections(): Promise<number>;
}

type Route = (path: string, res: http.ServerResponse, req: http.IncomingMessage) => boolean;

async function startWire(route: Route): Promise<Wire> {
	let concurrent = 0;
	const wire: Wire = {
		base: "",
		paths: [],
		accepts: 0,
		maxConcurrent: 0,
		close: async () => {},
		openConnections: async () => 0,
	};
	const server = http.createServer((req, res) => {
		const path = new URL(req.url ?? "/", "http://wire").pathname;
		wire.paths.push(path);
		concurrent += 1;
		wire.maxConcurrent = Math.max(wire.maxConcurrent, concurrent);
		res.on("close", () => {
			concurrent -= 1;
		});
		if (!route(path, res, req)) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "no route" }));
		}
	});
	server.on("connection", () => {
		wire.accepts += 1;
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	wire.base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
	wire.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
	wire.openConnections = () =>
		new Promise<number>((resolve) => server.getConnections((_err, n) => resolve(n)));
	return wire;
}

const pools: HttpTransport[] = [];
const wires: Wire[] = [];

afterEach(async () => {
	await Promise.all(pools.splice(0).map((p) => p.close()));
	await Promise.all(wires.splice(0).map((w) => w.close()));
});

function poolOf(opts: PoolOptions = {}): HttpTransport {
	const pool = createPool({ env: {}, retryBaseMs: 5, ...opts });
	pools.push(pool);
	return pool;
}

async function makeWire(route: Route): Promise<Wire> {
	const wire = await startWire(route);
	wires.push(wire);
	return wire;
}

/** 发一次请求并**读完响应体**（不读体时 undici 不会把连接还回 keep-alive 池）。 */
async function send(
	pool: HttpTransport,
	path: string,
	init: { method?: string; body?: string; signal?: AbortSignal } = {}
): Promise<{ status: number; attempts: number }> {
	const res = await pool.fetch(`${poolBase(pool)}${path}`, init);
	await res.text();
	return { status: res.status, attempts: attemptsOf(res) };
}

/** 池不携带 base：夹具在用例内把 base 存到 weak 表（避免把 URL 塞进池的公共面）。 */
const bases = new WeakMap<HttpTransport, string>();
function poolBase(pool: HttpTransport): string {
	return bases.get(pool) ?? "";
}
function bind(pool: HttpTransport, wire: Wire): void {
	bases.set(pool, wire.base);
}

function ok(res: http.ServerResponse, body: unknown = { ok: true }, status = 200): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

/**
 * 粘性门闸：放行前到达的请求挂起，放行后到达的请求**立即**完成。
 *
 * 🔴 病史：早先写成"放行时把当前挂起的都打开"（一次性 splice），在整仓并行跑时，
 * 排队中的那个请求在放行**之后**才真正发出，于是没有人再放行它 ⇒ 用例 5s 超时。
 * 判据必须对到达顺序不敏感（不是靠"跑得快"）。
 */
function stickyGate(): { route: Route; release(): void } {
	let released = false;
	const pending: Array<() => void> = [];
	return {
		route: (_path, res) => {
			if (released) ok(res);
			else pending.push(() => ok(res));
			return true;
		},
		release: () => {
			released = true;
			for (const open of pending.splice(0)) open();
		},
	};
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await delay(5);
	}
	throw new Error("waitFor: 条件在预算内没有成立");
}

function causeOf(err: unknown): { code?: string; phase?: string; attempts?: number } {
	return (err as { cause?: { code?: string; phase?: string; attempts?: number } }).cause ?? {};
}

// ---------------------------------------------------------------------------
describe("guard: 每代连接池的真实建连与复用（裁决 A）", () => {
	it("64 并发 gated GET ⇒ 活动 ≤64、真实 TCP 恰 16、第二轮复用不新建", async () => {
		const wire = await makeWire((_path, res) => {
			setTimeout(() => ok(res), 200);
			return true;
		});
		const pool = poolOf();
		bind(pool, wire);

		const burst = (): Promise<Array<{ status: number; attempts: number }>> =>
			Promise.all(Array.from({ length: 64 }, () => send(pool, "/x")));

		const inflight = burst();
		await delay(60);
		const peak = pool.stats().activeRequests;
		expect(peak).toBe(64);
		expect(pool.stats().waiting).toBe(0);

		const done = await inflight;
		expect(done).toHaveLength(64);
		expect(wire.maxConcurrent).toBeLessThanOrEqual(64);
		// 16 条真实 TCP：连接数由 scoped agent 的 connections 决定，不是请求数。
		expect(wire.accepts).toBe(16);
		expect(pool.stats().connects).toBe(16);
		expect(pool.stats().upstreamRequests).toBe(64);

		// 第二轮：keep-alive 复用 ⇒ 一条新连接都不建（pipelining:0 会让这里变成 64）。
		await burst();
		expect(wire.accepts).toBe(16);
		expect(pool.stats().connects).toBe(16);
		expect(pool.stats().upstreamRequests).toBe(128);
	});

	it("第 65 个并发请求进入有界队列（不拒绝、不无限堆积）", async () => {
		const wire = await makeWire((_path, res) => {
			setTimeout(() => ok(res), 200);
			return true;
		});
		const pool = poolOf();
		bind(pool, wire);

		const all = Promise.all(Array.from({ length: 65 }, () => send(pool, "/x")));
		await delay(60);
		expect(pool.stats().activeRequests).toBe(64);
		expect(pool.stats().waiting).toBe(1);
		expect(pool.stats().maxWaiting).toBe(1);
		await all;
		expect(pool.stats().waitMsTotal).toBeGreaterThan(0);
		expect(pool.stats().busyRejections).toBe(0);
	});

	it("两代池各自归因真实建连（数字归该代，不是进程级全局观测）", async () => {
		const wire = await makeWire((_path, res) => {
			ok(res);
			return true;
		});
		const a = poolOf();
		const b = poolOf();
		bind(a, wire);
		bind(b, wire);
		await send(a, "/x");
		await send(b, "/x");
		expect(a.stats().connects).toBe(1);
		expect(b.stats().connects).toBe(1);
		expect(wire.accepts).toBe(2);
	});
});

// ---------------------------------------------------------------------------
describe("guard: 有界队列与 RUNTIME_BUSY（attempts=0，零上游）", () => {
	it("队列满 ⇒ RUNTIME_BUSY，且被拒请求从不到达上游", async () => {
		const gate = stickyGate();
		const wire = await makeWire(gate.route);
		const pool = poolOf({ maxActive: 1, maxQueue: 1 });
		bind(pool, wire);

		const first = send(pool, "/x");
		await waitFor(() => wire.paths.length === 1);
		const queued = send(pool, "/x");
		const rejected = await send(pool, "/x").catch((err: unknown) => err);

		expect(causeOf(rejected)).toMatchObject({
			code: "RUNTIME_BUSY",
			phase: "request",
			attempts: 0,
		});
		expect(pool.stats().busyRejections).toBe(1);
		gate.release();
		await first;
		await queued;
		// 被拒的那次一次都没发出去：上游只看到前两个。
		expect(wire.paths).toHaveLength(2);
	});

	it("等待预算耗尽 ⇒ RUNTIME_BUSY（不是超时，也不是静默排队到无限）", async () => {
		const gate = stickyGate();
		const wire = await makeWire(gate.route);
		const pool = poolOf({ maxActive: 1, maxQueue: 4, waitBudgetMs: 60 });
		bind(pool, wire);

		const first = send(pool, "/x");
		await waitFor(() => wire.paths.length === 1);
		const started = Date.now();
		const rejected = await send(pool, "/x").catch((err: unknown) => err);
		const elapsed = Date.now() - started;
		expect(causeOf(rejected).code).toBe("RUNTIME_BUSY");
		expect(causeOf(rejected).attempts).toBe(0);
		expect(elapsed).toBeGreaterThanOrEqual(50);
		gate.release();
		await first;
		expect(wire.paths).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
describe("guard: 只有幂等 GET 有界重试（写请求零自动重放）", () => {
	it("POST 遇 503 ⇒ 恰好 1 次尝试；GET 503→200 ⇒ 2 次尝试", async () => {
		let flaky = 0;
		const wire = await makeWire((path, res) => {
			if (path === "/post") {
				ok(res, { error: "unavailable" }, 503);
				return true;
			}
			if (path === "/flaky") {
				flaky += 1;
				if (flaky === 1) ok(res, { error: "unavailable" }, 503);
				else ok(res, { recovered: true });
				return true;
			}
			return false;
		});
		const pool = poolOf();
		bind(pool, wire);

		const post = await send(pool, "/post", { method: "POST", body: JSON.stringify({ a: 1 }) });
		expect(post.status).toBe(503);
		expect(post.attempts).toBe(1);
		expect(wire.paths.filter((p) => p === "/post")).toHaveLength(1);

		const get = await send(pool, "/flaky");
		expect(get.status).toBe(200);
		expect(get.attempts).toBe(2);
		expect(wire.paths.filter((p) => p === "/flaky")).toHaveLength(2);
		expect(pool.stats().retries).toBe(1);
	});

	it("GET 一直 503 ⇒ 3 次尝试后返回最后一次响应，attempts=3", async () => {
		const wire = await makeWire((_path, res) => {
			ok(res, { error: "down" }, 503);
			return true;
		});
		const pool = poolOf();
		bind(pool, wire);
		const res = await send(pool, "/x");
		expect(res.status).toBe(503);
		expect(res.attempts).toBe(3);
		expect(wire.paths).toHaveLength(3);
		expect(pool.stats().retries).toBe(2);
	});

	it("429 尊重 Retry-After 但有上限（巨大的 Retry-After 被夹到 cap）", async () => {
		let first = true;
		const wire = await makeWire((_path, res) => {
			if (first) {
				first = false;
				res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
				res.end(JSON.stringify({ error: "slow down" }));
			} else ok(res, { recovered: true });
			return true;
		});
		const pool = poolOf({ retryAfterCapMs: 60 });
		bind(pool, wire);
		const started = Date.now();
		const res = await send(pool, "/x");
		const elapsed = Date.now() - started;
		expect(res.status).toBe(200);
		expect(res.attempts).toBe(2);
		// 1s 的 Retry-After 被 cap 压到 60ms：既真的等了，又不按服务端说的等 1 秒。
		expect(elapsed).toBeGreaterThanOrEqual(50);
		expect(elapsed).toBeLessThan(700);

		const stubborn = await makeWire((_path, res) => {
			res.writeHead(429, { "content-type": "application/json", "retry-after": "120" });
			res.end(JSON.stringify({ error: "slow down" }));
			return true;
		});
		const capped = poolOf({ retryAfterCapMs: 80, maxRetries: 1 });
		bind(capped, stubborn);
		const t0 = Date.now();
		const res2 = await send(capped, "/x");
		const waited = Date.now() - t0;
		expect(res2.status).toBe(429);
		expect(res2.attempts).toBe(2);
		expect(waited).toBeLessThan(900);
	});
});

// ---------------------------------------------------------------------------
describe("guard: 取消与代际失效不重试", () => {
	it("在途 GET 取消 ⇒ CANCELLED 且**不重试**（上游只收到一次）", async () => {
		const wire = await makeWire(() => true); // 永挂：请求只会在中止时结束
		const pool = poolOf();
		bind(pool, wire);
		const ac = new AbortController();
		const inflight = send(pool, "/x", { signal: ac.signal }).catch((err: unknown) => err);
		await waitFor(() => wire.paths.length === 1);
		ac.abort();
		const err = await inflight;
		expect(causeOf(err).code).toBe("CANCELLED");
		expect(causeOf(err).attempts).toBe(1);
		expect(wire.paths).toHaveLength(1);
		expect(pool.stats().retries).toBe(0);
	});

	it("还在队列里就取消 ⇒ 上游零请求（已排队未发不得再发）", async () => {
		const gate = stickyGate();
		const wire = await makeWire(gate.route);
		const pool = poolOf({ maxActive: 1, maxQueue: 4 });
		bind(pool, wire);
		const first = send(pool, "/x");
		await waitFor(() => wire.paths.length === 1);
		const ac = new AbortController();
		const queued = send(pool, "/x", { signal: ac.signal }).catch((err: unknown) => err);
		ac.abort();
		const err = await queued;
		expect(causeOf(err).code).toBe("CANCELLED");
		gate.release();
		await first;
		expect(wire.paths).toHaveLength(1);
	});

	it("close() 幂等：并发调用同一个 promise；关闭后不再接新请求且连接归零", async () => {
		const wire = await makeWire((_path, res) => {
			ok(res);
			return true;
		});
		const pool = poolOf();
		bind(pool, wire);
		await send(pool, "/x");
		const p1 = pool.close();
		const p2 = pool.close();
		expect(p1).toBe(p2);
		await Promise.all([p1, p2]);
		expect(pool.stats().closed).toBe(true);

		const rejected = await send(pool, "/x").catch((err: unknown) => err);
		expect(causeOf(rejected)).toMatchObject({ code: "RUNTIME_BUSY", attempts: 0 });
		expect(wire.paths).toHaveLength(1);
		const deadline = Date.now() + 3000;
		while (Date.now() < deadline && (await wire.openConnections()) > 0) await delay(20);
		expect(await wire.openConnections()).toBe(0);
		// 关闭已完成后再次 close 仍不抛（幂等到回收之后）。
		await expect(pool.close()).resolves.toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
describe("guard: 代理按每代环境构造（HTTP/HTTPS、大小写、no_proxy）", () => {
	/**
	 * 真实 CONNECT 代理（`proxyTunnel: true` 的必然形态：连 http:// 目标也会先 CONNECT）。
	 *
	 * 🔴 判据是"代理真的被用上了"，所以既记 CONNECT 的目标 authority，也记非隧道的绝对 URI；
	 * 分流两个方向（隧道双向 pipe）才让远端的真实服务器收到请求。
	 */
	async function startProxy(): Promise<{
		url: string;
		seen: string[];
		close(): Promise<void>;
	}> {
		const seen: string[] = [];
		const proxy = http.createServer((req, res) => {
			seen.push(req.url ?? "");
			const target = new URL(req.url ?? "");
			const upstream = http.request(
				{
					hostname: target.hostname,
					port: target.port,
					path: `${target.pathname}${target.search}`,
					method: req.method,
					headers: req.headers,
				},
				(ur) => {
					res.writeHead(ur.statusCode ?? 502, ur.headers);
					ur.pipe(res);
				}
			);
			upstream.on("error", () => {
				res.writeHead(502, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "proxy failed" }));
			});
			req.pipe(upstream);
		});
		proxy.on("connect", (req, clientSocket, head) => {
			seen.push(`CONNECT ${req.url ?? ""}`);
			const [host, port] = (req.url ?? "").split(":");
			const upstream = net.connect(Number(port), host, () => {
				clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				upstream.write(head);
				upstream.pipe(clientSocket);
				clientSocket.pipe(upstream);
			});
			upstream.on("error", () => clientSocket.destroy());
		});
		await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${String((proxy.address() as AddressInfo).port)}`;
		return {
			url,
			seen,
			close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
		};
	}

	const proxies: Array<{ close(): Promise<void> }> = [];
	afterEach(async () => {
		await Promise.all(proxies.splice(0).map((p) => p.close()));
	});

	it("大写 HTTP_PROXY / 小写 http_proxy 都真的走代理（CONNECT authority 是证据）", async () => {
		const proxy = await startProxy();
		proxies.push(proxy);
		for (const env of [{ HTTP_PROXY: proxy.url }, { http_proxy: proxy.url }]) {
			const wire = await makeWire((_path, res) => {
				ok(res);
				return true;
			});
			const pool = poolOf({ env });
			bind(pool, wire);
			await send(pool, "/through-proxy");
			const authority = new URL(wire.base).host;
			expect(proxy.seen).toContain(`CONNECT ${authority}`);
			// 隧道把请求真的送到了目标（不是代理解析出的假成功）。
			expect(wire.paths).toEqual(["/through-proxy"]);
		}
	});

	it("no_proxy 命中 ⇒ 直连（代理零命中）", async () => {
		const proxy = await startProxy();
		proxies.push(proxy);
		const wire = await makeWire((_path, res) => {
			ok(res);
			return true;
		});
		const pool = poolOf({ env: { HTTP_PROXY: proxy.url, NO_PROXY: "127.0.0.1" } });
		bind(pool, wire);
		await send(pool, "/direct");
		expect(proxy.seen).toHaveLength(0);
		expect(wire.paths).toEqual(["/direct"]);
	});
});
