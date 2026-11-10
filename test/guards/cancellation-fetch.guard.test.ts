/**
 * 守卫：取消必须真的捅到 HTTP（pi-onedev#172 轮 2 / P1-1；决议 #168「全链 AbortSignal」）。
 *
 * 病史（第 1 轮判词 P1-1）：`RequestOptions.signal` 被写进契约，注释宣称「Direct 实现把它
 * 直接交给 fetch」，但 `fetch(url, {method, headers, body})` 里**没有 signal**，`me()` 连形参
 * 都没有。当时的取消用例用的是自建替身 handler，只证明到 AbortController，没有任何用例会
 * 发现这一段缺失。本守卫因此把**终点钉在上游 HTTP**：
 *
 *   1. 假 OneDev 端点在**写完响应头之前**观测自己是否被提前关闭（`res.on("close")` 且
 *      `!res.writableEnded`）——只有真正的 socket 中止才会命中，客户端本地 reject 不会；
 *   2. 未传取消的调用方行为不变（同一端点照常 800ms 后成功）；
 *   3. UDS 侧必须**实传** signal（handler 转发给同一个 Direct 客户端）：signal -> cancel 帧 ->
 *      服务端该请求自己的 AbortController -> fetch。替身 handler 假贯通会在这里红。
 *
 * 🔴 变异自证：删掉 `src/client.ts` fetch 选项里的 `signal`（保留形参，可编译）⇒ 第 1、2 个
 * 用例红在 `cause.code === "CANCELLED"`（请求 800ms 后"成功"返回），UDS 用例红在
 * `closedEarly`（取消只停在本地 RPC，上游连接照常跑完）。
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DirectOneDevClient } from "../../src/client.js";
import type { AccountDescriptor } from "../../src/protocol/messages.js";
import { OneDevError } from "../../src/runtime/error.js";
import { UdsOneDevClient } from "../../src/uds/client.js";
import { type ProtocolHandlers, createProtocolServer } from "../../src/uds/server.js";
import { causeOf, tempSocketPath, waitFor } from "../support/uds-fixtures.js";

/** 取消未被传播时，请求会在 HOLD_MS 后"正常成功"——于是断言是行为判据，不是超时判据。 */
const HOLD_MS = 800;

interface Hit {
	path: string;
	/** 上游在写响应头之前就观测到连接关闭（= fetch 真的被 abort 打断）。 */
	closedEarly: boolean;
}

const hits: Hit[] = [];
const timers = new Set<ReturnType<typeof setTimeout>>();
const disposers: Array<() => void | Promise<void>> = [];
let server: http.Server;
let base = "";

function hitsOf(path: string): Hit[] {
	return hits.filter((h) => h.path === path);
}

beforeAll(async () => {
	server = http.createServer((req, res) => {
		const path = new URL(req.url ?? "/", "http://fake").pathname;
		const hit: Hit = { path, closedEarly: false };
		hits.push(hit);
		// 「写完响应头之前被关闭」= 连接被真的中止（不是正常收尾）。
		res.on("close", () => {
			if (!res.writableEnded) hit.closedEarly = true;
		});
		const hold = path.endsWith("/fast") ? 100 : HOLD_MS;
		const timer = setTimeout(() => {
			timers.delete(timer);
			if (res.writableEnded || res.destroyed) return;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(path.endsWith("/me") ? { id: 1, name: "cancel-user" } : { ok: true }));
		}, hold);
		timers.add(timer);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
	for (const t of timers) clearTimeout(t);
	await new Promise<void>((r) => server.close(() => r()));
});

afterEach(async () => {
	for (const fn of disposers.splice(0).reverse()) await fn();
	hits.length = 0;
});

/**
 * 每个用例一个新客户端（me 缓存与计量桶都按账号隔离，不走进程级共享）。
 * 假凭证用**低熵**占位符：`token: "<高熵值>"` 会命中 gitleaks generic-api-key 的
 * 关键字+熵(≥3.7)判据，真告警会被这类噪声淹没（pi-onedev#172 轮 4 / W-6）。
 */
function directClient(accountName: string): DirectOneDevClient {
	const cli = new DirectOneDevClient({ name: accountName, server: base, token: "test-token" });
	disposers.push(() => cli.dispose());
	return cli;
}

function descriptor(accountName: string): AccountDescriptor {
	return {
		configPath: "/mnt/tmp/pi-onedev-w2-evidence/config.json",
		selection: { kind: "explicit", accountName },
		server: base,
		login: accountName,
		credential: { kind: "token" },
	};
}

/** daemon 替身（W3 的真实形状）：handler 把 signal **实传**给下游 Direct 客户端。 */
async function startDaemon(
	upstream: DirectOneDevClient,
	prefix: string
): Promise<{ socketPath: string; accountName: string }> {
	const tmp = tempSocketPath(prefix);
	const handlers: ProtocolHandlers = {
		me: async (_account, signal) => upstream.me(signal),
		request: async (_account, spec, signal) => ({
			body: await upstream.request(spec.method, spec.path, {
				...(spec.query === undefined ? {} : { query: spec.query }),
				...(spec.body === undefined ? {} : { body: spec.body }),
				signal,
			}),
		}),
		invalidate: async () => ({ invalidated: true }),
		status: async (facts) => facts,
	};
	const proto = await createProtocolServer({
		socketPath: tmp.socketPath,
		instanceId: "cancel-instance",
		serverVersion: "0.1.0-test",
		handlers,
	});
	disposers.push(async () => {
		await proto.close();
		tmp.cleanup();
	});
	return { socketPath: tmp.socketPath, accountName: upstream.accountName };
}

describe("guard: Direct 的取消终点是 fetch（P1-1）", () => {
	it("abort 在途 request ⇒ CANCELLED 且上游 HTTP 观测到连接提前关闭", async () => {
		const cli = directClient("cancel-direct");
		const ac = new AbortController();
		const inflight = cli.request("POST", "/issues", { body: { title: "x" }, signal: ac.signal });
		await waitFor(() => hitsOf("/~api/issues").length === 1);
		ac.abort();
		const err = await inflight.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OneDevError);
		expect(causeOf(err)?.code).toBe("CANCELLED");
		expect(causeOf(err)?.phase).toBe("request");
		// 终点判据：socket 真的被中止（不是客户端本地 reject 而已）。
		await waitFor(() => hitsOf("/~api/issues")[0]?.closedEarly === true);
		// 取消不重放：上游只被调用了一次。
		expect(hitsOf("/~api/issues")).toHaveLength(1);
	});

	it("me(signal) 同办：未命中的身份请求被取消 ⇒ CANCELLED 且上游连接提前关闭", async () => {
		const cli = directClient("cancel-me");
		const ac = new AbortController();
		const inflight = cli.me(ac.signal);
		await waitFor(() => hitsOf("/~api/users/me").length === 1);
		ac.abort();
		expect(causeOf(await inflight.catch((e: unknown) => e))?.code).toBe("CANCELLED");
		await waitFor(() => hitsOf("/~api/users/me")[0]?.closedEarly === true);
	});
});

describe("guard: UDS 取消链整段存在（signal -> cancel 帧 -> controller -> fetch）", () => {
	it("客户端 abort ⇒ 上游 HTTP 在响应头之前被中止（禁止替身假贯通）", async () => {
		const upstream = directClient("cancel-uds");
		const daemon = await startDaemon(upstream, "pi-onedev-w2-cx-uds-");
		const cli = new UdsOneDevClient({
			socketPath: daemon.socketPath,
			account: descriptor("cancel-uds"),
		});
		disposers.push(() => {
			cli.close();
		});
		const ac = new AbortController();
		const inflight = cli.request("POST", "/issues", { body: { title: "y" }, signal: ac.signal });
		// 上游已经收到请求 ⇒ 取消发生在"已发请求"阶段（决议 #168 关心的那一段）。
		await waitFor(() => hitsOf("/~api/issues").length === 1);
		ac.abort();
		const err = await inflight.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OneDevError);
		expect(causeOf(err)?.code).toBe("CANCELLED");
		// 🔴 这一行是 P1-1 的判据：没有它，取消只停在本地 RPC，上游照常跑完。
		await waitFor(() => hitsOf("/~api/issues")[0]?.closedEarly === true);
		expect(hitsOf("/~api/issues")).toHaveLength(1);
	});
});

describe("guard: 取消只影响自己的调用", () => {
	it("取消 A 不误伤同一客户端并发的 B（B 正常完成，且 A 的上游连接被中止）", async () => {
		const cli = directClient("cancel-isolation");
		const ac = new AbortController();
		const slow = cli.request("GET", "/issues", { signal: ac.signal });
		const fast = cli.request("GET", "/fast", {});
		await waitFor(() => hitsOf("/~api/issues").length === 1);
		ac.abort();
		expect(causeOf(await slow.catch((e: unknown) => e))?.code).toBe("CANCELLED");
		expect(await fast).toEqual({ ok: true });
		await waitFor(() => hitsOf("/~api/issues")[0]?.closedEarly === true);
	});
});
