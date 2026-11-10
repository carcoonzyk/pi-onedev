/**
 * 计量分离守卫（pi-onedev#171；地图 #163「架构事实：新建 OneDevClient 不等于已证明
 * 新建 TCP 连接；现有 fetch 路径、身份缓存及凭证进程开销须分别测量」）。
 *
 * ---------------------------------------------------------------------------
 * 五条互不冒充的账（决议 #168）
 * ---------------------------------------------------------------------------
 *   requests.total / byMethod   上游请求（按方法分：GET 只读、写请求不可重放）
 *   latencyMs                   请求往返（count/total/max/last）
 *   credentialResolutions       pi-vault-rust 真实解析次数（token 账号恒 0）
 *   me.upstreamAttempts / me.upstreamOk / me.cacheHits
 *                               身份缓存命中 vs 真打上游（尝试 vs 成功分开记：失败不缓存
 *                               必须能被计数区分——"尝试"涨而"成功"不涨）
 *   connections.observed        **真实 TCP 建连**（唯一来源 `undici:client:connected`）
 *
 * 🔴 红线：`connections.observed` 只能来自 socket 事件。构造 N 个客户端、或 `new
 * Client()` 次数，都不许冒充"建连"。本文件用**真实本地 HTTP 服务器**验证：不发请求时
 * 建连事实必须为空；发一次之后该端点恰好 +1。
 *
 * 🔴 第二条红线：观测器是**进程级单订阅 + 引用计数释放**。3 个客户端在场时一次建连只能
 * 记 1（3 个订阅者会记 3）；全部释放后订阅必须真的退订（`hasSubscribers === false`）。
 */
import diagnosticsChannel from "node:diagnostics_channel";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DirectOneDevClient } from "../src/client.js";
import { connectionObserverRefCount } from "../src/runtime/metrics.js";
import type { ResolvedAccount } from "../src/types.js";
import { resolveCredential } from "../src/vault.js";

const CONNECTED = "undici:client:connected";

/** 每个用例自建自清的真实 HTTP 服务器（各用新端口 ⇒ 建连事实可从 0 起算）。 */
const servers: http.Server[] = [];
const clients: DirectOneDevClient[] = [];

afterEach(async () => {
	for (const cli of clients.splice(0)) cli.dispose?.();
	for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

interface Wire {
	base: string;
	endpoint: string;
	hits: string[];
}

async function startServer(status = 200): Promise<Wire> {
	const hits: string[] = [];
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		hits.push(url.pathname);
		res.writeHead(status, { "content-type": "application/json" });
		if (url.pathname === "/~api/users/me") res.end(JSON.stringify({ id: 7, name: "metrics-user" }));
		else res.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	servers.push(server);
	const port = (server.address() as AddressInfo).port;
	return { base: `http://127.0.0.1:${port}`, endpoint: `127.0.0.1:${port}`, hits };
}

function account(base: string, name: string, token = "metrics-token-0123456789"): ResolvedAccount {
	return { name, server: base, token };
}

function make(wire: Wire, name: string): DirectOneDevClient {
	const cli = new DirectOneDevClient(account(wire.base, name));
	clients.push(cli);
	return cli;
}

/** diagnostics 通道上真的挂了几个订阅者（Node 24 的 `_subscribers` 是数组）。 */
function listenerCount(): number {
	const channel = diagnosticsChannel.channel(CONNECTED) as unknown as {
		_subscribers?: unknown;
		hasSubscribers: boolean;
	};
	const subs = channel._subscribers;
	if (Array.isArray(subs)) return subs.length;
	if (subs !== undefined) return 1;
	return channel.hasSubscribers ? 1 : 0;
}

describe("guard: 计量分离（pi-onedev#171）", () => {
	it("构造 3 个客户端：所有计数为 0，真实建连为空（构造 ≠ 建连）", async () => {
		const wire = await startServer();
		const trio = [0, 1, 2].map(() => make(wire, "metrics-zero"));
		for (const cli of trio) {
			const snap = cli.metricsSnapshot();
			expect(snap.requests).toEqual({ total: 0, byMethod: {} });
			expect(snap.latencyMs).toEqual({ count: 0, total: 0, max: 0, last: 0 });
			expect(snap.credentialResolutions).toBe(0);
			expect(snap.me).toEqual({ upstreamAttempts: 0, upstreamOk: 0, cacheHits: 0 });
			expect(snap.queue).toEqual({ waiting: 0, maxWaiting: 0, waitMsTotal: 0 });
			// connections.observed 是**进程级**事实（跨账号共享端点计数），所以不能在这里
			// 断言"整张表为空"；能断言的是这条铁律：**构造客户端没有连过这个端点**。
			expect(snap.connections.observed[wire.endpoint]).toBeUndefined();
		}
		expect(wire.hits).toEqual([]);
	});

	it("1 次 GET：requests=1 / byMethod.GET=1 / latencyMs.count=1 / 该端点真实建连恰好 +1", async () => {
		const wire = await startServer();
		// 3 个同账号客户端在场：单订阅 ⇒ 一次建连只记一次（3 个订阅者会记 3 次）。
		const trio = [0, 1, 2].map(() => make(wire, "metrics-one-get"));
		await trio[0].get("/ping");

		const snap = trio[0].metricsSnapshot();
		expect(snap.requests.total).toBe(1);
		expect(snap.requests.byMethod).toEqual({ GET: 1 });
		expect(snap.latencyMs.count).toBe(1);
		expect(snap.latencyMs.last).toBeGreaterThanOrEqual(0);
		expect(snap.latencyMs.max).toBeGreaterThanOrEqual(snap.latencyMs.last);
		expect(snap.latencyMs.total).toBeGreaterThanOrEqual(snap.latencyMs.last);
		expect(snap.connections.source).toBe(CONNECTED);
		expect(snap.connections.observed[wire.endpoint]).toBe(1);
		// 同账号的三个客户端看到同一份账号级事实（进程级事实的 per-account 视图）。
		expect(trio[2].metricsSnapshot().requests.total).toBe(1);
		expect(wire.hits).toEqual(["/~api/ping"]);
	});

	it("me() 两次：upstreamAttempts=1 / upstreamOk=1 / cacheHits=1（缓存命中不冒充上游请求）", async () => {
		const wire = await startServer();
		const cli = make(wire, "metrics-me");
		const first = await cli.me();
		const second = await cli.me();
		expect(first.name).toBe("metrics-user");
		expect(second).toBe(first);
		const snap = cli.metricsSnapshot();
		expect(snap.me).toEqual({ upstreamAttempts: 1, upstreamOk: 1, cacheHits: 1 });
		// 缓存命中不产生请求：只有那次真的上游 me 走 GET。
		expect(snap.requests.total).toBe(1);
		expect(wire.hits).toEqual(["/~api/users/me"]);
	});

	/**
	 * pi-onedev#171 轮 2 / P2-5：`me` 的计数必须能区分「尝试」与「成功」。
	 *
	 * 病史：轮 1 里 `metrics.recordMeUpstream()` 在 `await` **之前**自增，于是它计的是
	 * 尝试数——W4 的验收项「失败不缓存」无法用这个计数验证（失败也会 +1）。拆成
	 * `upstreamAttempts` / `upstreamOk` 后，一次失败连打两次的形态是
	 * `attempts=2, ok=0, cacheHits=0`：既证明**没有写缓存**（cacheHits 不动），
	 * 也证明重试真的又打了一次上游（attempts 涨而 ok 不涨）。
	 */
	it("🔴 me() 失败不缓存：attempts 涨、ok 不涨、cacheHits 不动", async () => {
		const wire = await startServer(500);
		const cli = make(wire, "metrics-me-fail");

		await expect(cli.me()).rejects.toThrow(/HTTP 500/);
		expect(cli.metricsSnapshot().me).toEqual({
			upstreamAttempts: 1,
			upstreamOk: 0,
			cacheHits: 0,
		});

		// 第二次仍打上游（没有把失败结果缓存下来），并且仍没有"成功"。
		await expect(cli.me()).rejects.toThrow(/HTTP 500/);
		expect(cli.metricsSnapshot().me).toEqual({
			upstreamAttempts: 2,
			upstreamOk: 0,
			cacheHits: 0,
		});
		expect(wire.hits).toEqual(["/~api/users/me", "/~api/users/me"]);
	});

	it("凭证：token 账号 credentialResolutions=0；vaultKey 账号每次真实解析 +1", async () => {
		const wire = await startServer();
		const tokenClient = make(wire, "metrics-token");
		expect(tokenClient.metricsSnapshot().credentialResolutions).toBe(0);

		const vaultAccount: ResolvedAccount = {
			name: "metrics-vault",
			server: wire.base,
			token: "",
			vaultKey: "onedev:metrics",
		};
		const secret = await resolveCredential(vaultAccount, async () => "vault-secret-0123456789");
		const vaultClient = new DirectOneDevClient({ ...vaultAccount, token: secret });
		clients.push(vaultClient);
		expect(vaultClient.metricsSnapshot().credentialResolutions).toBe(1);
		await resolveCredential(vaultAccount, async () => "vault-secret-0123456789");
		expect(vaultClient.metricsSnapshot().credentialResolutions).toBe(2);
		// 凭证解析不是传输：没有请求、也没有连过这个端点。
		expect(vaultClient.metricsSnapshot().requests.total).toBe(0);
		expect(vaultClient.metricsSnapshot().connections.observed[wire.endpoint]).toBeUndefined();
	});

	it("构造 N 个客户端不增加 diagnostics 监听器数量；全部释放后订阅真的退订", async () => {
		const wire = await startServer();
		const before = listenerCount();
		const trio = [0, 1, 2].map(() => make(wire, "metrics-listeners"));
		expect(listenerCount()).toBe(before === 0 ? 1 : before);
		expect(connectionObserverRefCount()).toBe(3);

		for (const cli of trio) cli.dispose();
		clients.length = 0;
		expect(connectionObserverRefCount()).toBe(0);
		expect(diagnosticsChannel.channel(CONNECTED).hasSubscribers).toBe(false);
		expect(listenerCount()).toBe(0);

		// 释放后可重新订阅（引用计数没有把通道锁死）。
		const again = make(wire, "metrics-listeners");
		expect(listenerCount()).toBe(1);
		expect(again.metricsSnapshot().connections.observed[wire.endpoint]).toBeUndefined();
		expect(again.metricsSnapshot().connections.source).toBe(CONNECTED);
	});
});
