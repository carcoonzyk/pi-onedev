/**
 * 客户端生命周期（pi-onedev#180）：**close() 可达、幂等、不复活**。
 *
 * ---------------------------------------------------------------------------
 * 病史
 * ---------------------------------------------------------------------------
 * `UdsOneDevClient.close()` 全仓只有 doctor 的探针在调（业务四工具从不调用），于是客户端的
 * UDS 连接一旦建立就活到进程退出：脚本模式下把宿主事件循环吊死（真机 `pi -p` 240s 不退），
 * 交互模式下每个工具调用漏一条连接（daemon 的"无客户端才闲置退出"因此永远不成立）。
 *
 * 修法有两条腿，本文件盯第二条（第一条 = socket 的 ref/unref，由
 * `test/guards/client-exit.guard.test.ts` 用**真实子进程退出码**判）：
 *  - 宿主在 agent 收尾（`agent_settled`）与会话关闭（`session_shutdown`）时把本轮建过的
 *    客户端关掉 —— 于是 `close()` 真的可达；
 *  - `close()` 必须幂等，且**在建连途中被调用时不得复活**（否则"关闭"之后 socket 还在）。
 */
import * as net from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createClient } from "../src/client-factory.js";
import register from "../src/index.js";
import { OneDevError } from "../src/runtime/error.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import { ProtocolConnection } from "../src/uds/connection.js";
import {
	closeAllLiveClients,
	liveClientCount,
	registerLiveClient,
	releaseLiveClient,
} from "../src/uds/live-clients.js";
import { createProtocolServer } from "../src/uds/server.js";
import {
	type Sandbox,
	cleanupSandbox,
	makeSandbox,
	startFakeOneDev,
	writeConfig,
} from "./support/daemon-harness.js";
import { ACCOUNT, causeOf, tempSocketPath, waitFor } from "./support/uds-fixtures.js";

const cleanups: Array<() => Promise<void> | void> = [];
/**
 * 🔴 顶层 afterEach **不做** `vi.unstubAllEnvs()`（r1 P1-3）。
 *
 * 病史：env stub 写在某个 describe 的 `beforeAll` 里、由这里统一 unstub，于是同一个
 * describe 的**第二个**用例跑在真实环境上（读 `~/.pi/agent/pi-onedev.json`）—— 门禁绿只是
 * "作者机器恰好有配置"的偶然，净环境/CI 必红，断言对象也不是夹具。现在 env 的
 * stub/unstub 成对收在需要它的 describe 内。
 */
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** 替身客户端：只记录自己被打了几次 close()。 */
function stubClient(): { close(): void; calls: number } {
	const s = {
		calls: 0,
		close() {
			s.calls += 1;
		},
	};
	return s;
}

/** 在途 promise 的结算预算：close() 之后必须**立即**落地；等满这个预算就是挂住了。 */
const SETTLE_BUDGET_MS = 2000;

type Settled =
	| { kind: "resolved"; value: unknown }
	| { kind: "rejected"; error: unknown }
	| { kind: "timeout" };

/**
 * 有界等待一个 promise 的结局。
 *
 * 为什么不用 `await expect(p).rejects`：close() 没拆掉 socket 时该 promise **永不结算**，
 * 断言根本走不到，用例只会等 vitest 超时——红点被归因成"用例超时"而不是"机制缺失"。
 * 有界等待把"永不落地"变成一个可点名的 `timeout` 结局。
 */
async function settleWithin(promise: Promise<unknown>, budgetMs: number): Promise<Settled> {
	// 超时分支之后原 promise 仍可能**稍后**被清理路径拒绝（socket 最终被销毁）：先挂一个
	// 空 catch，避免它变成 unhandled rejection 把红点搞成"STACK_TRACE_ERROR"。
	void promise.catch(() => undefined);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<Settled>((resolve) => {
		timer = setTimeout(() => resolve({ kind: "timeout" }), budgetMs);
	});
	try {
		return await Promise.race([
			promise.then(
				(value): Settled => ({ kind: "resolved", value }),
				(error): Settled => ({ kind: "rejected", error })
			),
			timeout,
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** 静默 daemon：只 accept、永不回帧（"对端活着但不说话"的真实形态）。 */
interface SilentDaemon {
	sockets: Set<net.Socket>;
	close(): Promise<void>;
}

async function startSilentDaemon(socketPath: string): Promise<SilentDaemon> {
	const sockets = new Set<net.Socket>();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		// 读但**不回**：握手永远等不到 ack。（必须真的把字节读掉，否则内核缓冲里积着
		// 未读数据时 FIN 排在后面，'close' 永远不触发，夹具会误报"socket 还活着"。）
		socket.resume();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.once("listening", () => resolve());
		server.listen(socketPath);
	});
	return {
		sockets,
		async close() {
			for (const socket of sockets) socket.destroy();
			sockets.clear();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

describe("close()：建连途中被调用不得复活连接", () => {
	it("close() 发生在握手途中 ⇒ 该次调用以断开结束，且连接不会在之后被装回 this.conn", async () => {
		const tmp = tempSocketPath("pi-onedev-w7-close-race-");
		cleanups.push(() => tmp.cleanup());
		const server = await createProtocolServer({
			socketPath: tmp.socketPath,
			instanceId: "lifetime-instance",
			serverVersion: "0.1.0-test",
			handlers: {
				me: async () => ({ id: 1, name: "lifetime-user" }),
				request: async () => ({ body: {} }),
				invalidate: async () => ({ invalidated: true }),
				status: async (facts) => facts,
			},
		});
		cleanups.push(() => server.close());

		const cli = new UdsOneDevClient({ socketPath: tmp.socketPath, account: ACCOUNT });
		cleanups.push(() => cli.close());
		// 同一 tick 内 close()：此时连接还在建（handshake 未回）—— 这里没有 await，竞态是确定的。
		const inFlight = cli.runtimeStatus();
		cli.close();

		await expect(
			inFlight,
			"close() 之后那次建连仍被装回 this.conn：socket 被复活（close 不可靠）"
		).rejects.toBeInstanceOf(OneDevError);
		expect(cli.observation().connected, "close() 之后仍观测到连接：建连结果覆盖了关闭状态").toBe(
			false
		);
	});
});

describe("close()：真的拆掉 socket（判据在服务端，不在客户端字段）", () => {
	it("在途请求 + close() ⇒ pending 以 DAEMON_DISCONNECTED 结束，且服务端观测到连接归零", async () => {
		// r1 P1-1：旧断言只看 `observation().connected`，而它与 `this.conn` **同源**
		// （client.ts 的 observation 直接读 this.conn）—— 把字段置 null 就能满足，是机制的影子。
		// 这里换成两条不受客户端字段影响的事实：
		//  ① 在途 promise 的结局（conn.close() ⇒ failAll ⇒ 拒绝）；
		//  ② 真实 server 的连接数（socket 真被 destroy 才会归零）。
		const tmp = tempSocketPath("pi-onedev-w7-close-live-");
		cleanups.push(() => tmp.cleanup());
		const server = await createProtocolServer({
			socketPath: tmp.socketPath,
			instanceId: "close-live-instance",
			serverVersion: "0.1.0-test",
			handlers: {
				me: async () => ({ id: 1, name: "close-user" }),
				// 永不结算：请求确定停在服务端，断开只能由客户端侧的 close() 发起。
				request: () => new Promise<never>(() => undefined),
				invalidate: async () => ({ invalidated: true }),
				status: async (facts) => facts,
			},
		});
		cleanups.push(() => server.close());

		const cli = new UdsOneDevClient({ socketPath: tmp.socketPath, account: ACCOUNT });
		cleanups.push(() => cli.close());
		const pending = cli.get("/slow");
		await waitFor(() => server.activeRequestCount() === 1);
		expect(server.connectionCount(), "夹具前提：客户端连接已建立").toBe(1);

		cli.close();

		const settled = await settleWithin(pending, SETTLE_BUDGET_MS);
		expect(
			settled.kind,
			"close() 之后在途请求迟迟不结算：close() 只把字段置 null，socket 仍活着（fd/连接静默泄漏）"
		).toBe("rejected");
		expect(settled.kind === "rejected" ? causeOf(settled.error)?.code : null).toBe(
			"DAEMON_DISCONNECTED"
		);
		await expect(
			waitFor(() => server.connectionCount() === 0),
			"close() 之后服务端仍看到这条连接：socket 没有被真正 destroy"
		).resolves.toBeUndefined();
	});
});

describe("建连/握手：close() 与预算都必须能收手（r1 P1-2）", () => {
	it("握手途中 close() ⇒ 立刻以 DAEMON_DISCONNECTED 结束，并拆掉这条建了一半的连接", async () => {
		const tmp = tempSocketPath("pi-onedev-w7-silent-close-");
		cleanups.push(() => tmp.cleanup());
		const silent = await startSilentDaemon(tmp.socketPath);
		cleanups.push(() => silent.close());

		const cli = new UdsOneDevClient({ socketPath: tmp.socketPath, account: ACCOUNT });
		cleanups.push(() => cli.close());
		const pending = cli.runtimeStatus();
		// 等对面真的 accept 了这条连接：此刻 hello 已发出、ack 永不到 ⇒ 客户端停在"建连中"。
		await waitFor(() => silent.sockets.size === 1);

		cli.close();

		const settled = await settleWithin(pending, SETTLE_BUDGET_MS);
		expect(
			settled.kind,
			"close() 没能终止在握手中的建连：promise 永久 pending（#180 的同型挂死仍可达）"
		).toBe("rejected");
		expect(settled.kind === "rejected" ? causeOf(settled.error)?.code : null).toBe(
			"DAEMON_DISCONNECTED"
		);
		await expect(
			waitFor(() => silent.sockets.size === 0),
			"close() 之后对端仍看到连接：建连中的 socket 没有被 destroy（fd 泄漏）"
		).resolves.toBeUndefined();
	});

	it("静默 daemon ⇒ 建链预算到点即以 CONNECT_TIMEOUT 结束（不无限挂）", async () => {
		const tmp = tempSocketPath("pi-onedev-w7-silent-timeout-");
		cleanups.push(() => tmp.cleanup());
		const silent = await startSilentDaemon(tmp.socketPath);
		cleanups.push(() => silent.close());

		const cli = new UdsOneDevClient({
			socketPath: tmp.socketPath,
			account: ACCOUNT,
			openTimeoutMs: 250,
		});
		cleanups.push(() => cli.close());

		// r2 W-1：settleWithin 的 5000ms 预算**等于** vitest 默认 per-test 超时 ⇒ 挂住时红点
		// 读作 `Test timed out in 5000ms`（归因成"用例超时"），而不是下面那句点名机制的断言。
		const settled = await settleWithin(cli.runtimeStatus(), 5000);
		expect(
			settled.kind,
			"静默 daemon 让握手无限挂住：建链没有时间预算（doctor 的 withTimeout 之后客户端仍挂）"
		).toBe("rejected");
		expect(settled.kind === "rejected" ? causeOf(settled.error)?.code : null).toBe(
			"CONNECT_TIMEOUT"
		);
		await expect(
			waitFor(() => silent.sockets.size === 0),
			"预算到点后 socket 仍连着：超时只拒绝了调用，没有销毁连接"
		).resolves.toBeUndefined();
	}, 15_000);
});

/**
 * 建链预算的**解除**（r2 P1-1）与建链入口的**早退**（r2 W-3）。
 *
 * 病史：`open()` 在 `finally` 里解除预算，但删掉那一行之后 20 条用例里 19 条仍然绿 ——
 * 退出耗时从 77–1301ms 变成 10081–10085ms，全部"通过"，唯一红点还是夹具的 30s 恰好超过守卫
 * 的 15s 预算。于是这条接线（本票新增机制）当时没有任何判别性守卫。
 *
 * 两个直判据：
 *  1. **行为面**：预算 250ms、上游 900ms ⇒ 跨过预算的在途请求必须**成功**。定时器没解除时，
 *     10s/250ms 到点的回调会以 CONNECT_TIMEOUT 打死这条**健康**连接（跨预算的请求被误判建链
 *     超时）—— 这是 #180 的同型缺陷，只是有界。
 *  2. **入口面**：已经作废的 signal ⇒ 一个字节都不发、也不建 socket（不留下半成品 fd）。
 */
describe("建链预算：握手完成后必须解除（r2 P1-1 / W-3）", () => {
	it("跨过 openTimeoutMs 的在途请求仍然成功：预算不许打死已握手的连接", async () => {
		const tmp = tempSocketPath("pi-onedev-w7-budget-disarm-");
		cleanups.push(() => tmp.cleanup());
		const SLOW_UPSTREAM_MS = 900;
		const server = await createProtocolServer({
			socketPath: tmp.socketPath,
			instanceId: "budget-disarm-instance",
			serverVersion: "0.1.0-test",
			handlers: {
				me: async () => ({ id: 1, name: "budget-user" }),
				// 慢上游：响应**必然**落在建链预算（250ms）之后 ⇒ 预算若还钉在连接上，就会先开火。
				request: async () => {
					await new Promise((resolve) => setTimeout(resolve, SLOW_UPSTREAM_MS));
					return { body: { ok: true } };
				},
				invalidate: async () => ({ invalidated: true }),
				status: async (facts) => facts,
			},
		});
		cleanups.push(() => server.close());

		const cli = new UdsOneDevClient({
			socketPath: tmp.socketPath,
			account: ACCOUNT,
			openTimeoutMs: 250,
		});
		cleanups.push(() => cli.close());

		const settled = await settleWithin(cli.get("/slow"), SLOW_UPSTREAM_MS * 4);
		// 判据：结局是"成功"（而不是"被 CONNECT_TIMEOUT 打死"）。拒绝时把 code 打进失败文案，
		// 这样红点直接点名"预算开火了"，而不是读作一条泛泛的失败。
		expect(
			settled.kind === "rejected" ? causeOf(settled.error)?.code : "resolved",
			"握手早已完成，建链预算却仍开火：定时器钉在健康连接上，跨过预算的在途请求被 CONNECT_TIMEOUT 打死（r2 P1-1）"
		).toBe("resolved");
		expect(settled.kind === "resolved" ? settled.value : null).toEqual({ ok: true });
	});

	it("已经作废的 signal ⇒ 一个字节都不发、也不建 socket（W-3：入口早退的直判据）", async () => {
		const controller = new AbortController();
		controller.abort();
		let connects = 0;
		const err = await ProtocolConnection.open({
			socketPath: "/nonexistent/pi-onedev-w7-never.sock",
			connect: () => {
				connects += 1;
				throw new Error("已作废的建链不该调用 connect");
			},
			signal: controller.signal,
			onViolation: () => undefined,
		}).then(
			() => null,
			(error: unknown) => error
		);
		expect(
			err,
			"已作废的 signal 没有在建链入口就收手（建连被调用了 / 抛的不是 DAEMON_DISCONNECTED）：close() 之后还会留下半成品 socket（fd 泄漏）"
		).toBeInstanceOf(OneDevError);
		expect(causeOf(err)?.code).toBe("DAEMON_DISCONNECTED");
		expect(connects, "已作废的建链仍然调用了 connect：一个字节都不该发").toBe(0);
	});
});

describe("注册表：先摘再关，每条只关一次", () => {
	it("closeAllLiveClients 关掉全部在册客户端，重复调用是真实的零（幂等）", () => {
		const a = stubClient();
		const b = stubClient();
		registerLiveClient(a);
		registerLiveClient(b);
		expect(liveClientCount()).toBe(2);

		expect(closeAllLiveClients()).toEqual({ closed: 2, failed: 0 });
		expect([a.calls, b.calls]).toEqual([1, 1]);
		expect(liveClientCount()).toBe(0);
		// 第二次：没有在册客户端 ⇒ 真实的零，不是"再关一遍"。
		expect(closeAllLiveClients()).toEqual({ closed: 0, failed: 0 });
		expect([a.calls, b.calls]).toEqual([1, 1]);
	});

	it("重复登记同一条是幂等的；close() 自己摘除后收尾不会再关它", () => {
		const s = stubClient();
		registerLiveClient(s);
		registerLiveClient(s);
		expect(liveClientCount()).toBe(1);
		// 模拟客户端自身的 close()：摘除 + 自行销毁。
		releaseLiveClient(s);
		s.close();
		expect(liveClientCount()).toBe(0);
		expect(closeAllLiveClients()).toEqual({ closed: 0, failed: 0 });
		expect(s.calls).toBe(1);
	});

	it("close() 内部再次触发收尾（重入）⇒ 不递归、不重复关闭（「先摘再关」的判据）", () => {
		const reentrant = {
			calls: 0,
			close() {
				reentrant.calls += 1;
				closeAllLiveClients();
			},
		};
		registerLiveClient(reentrant);
		expect(closeAllLiveClients()).toEqual({ closed: 1, failed: 0 });
		expect(reentrant.calls).toBe(1);
	});

	it("单个 close() 抛错不阻断其余，失败计数可见（不静默吞）", () => {
		const bad = {
			close() {
				throw new Error("boom");
			},
		};
		const good = stubClient();
		registerLiveClient(bad);
		registerLiveClient(good);
		expect(closeAllLiveClients()).toEqual({ closed: 1, failed: 1 });
		expect(good.calls).toBe(1);
		expect(liveClientCount()).toBe(0);
	});
});

describe("宿主钩子：agent_settled / session_shutdown 必须真的关掉本轮客户端", () => {
	let sandbox: Sandbox;
	let fake: Awaited<ReturnType<typeof startFakeOneDev>>;
	const handlers = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();

	/**
	 * 🔴 env 的 stub/unstub **成对收在本 describe 内**（r1 P1-3）。
	 *
	 * 病史：五个 stub 写在 `beforeAll` 里、由顶层 `afterEach` 的 `unstubAllEnvs()` 清掉 ——
	 * 于是本 describe 的第二个用例读到**真实** `~/.pi/agent/pi-onedev.json` 与真实
	 * `XDG_RUNTIME_DIR`（复现：`PI_ONEDEV_CONFIG_FILE=<不存在>` ⇒ 1 failed，净环境/CI 必红）。
	 * 现在每个用例开始前重新 stub，结束后只清本 describe 的 stub。
	 */
	beforeEach(() => {
		vi.stubEnv("PI_ONEDEV_CONFIG_FILE", sandbox.configPath);
		vi.stubEnv("PI_ONEDEV_SOCKET_PATH", sandbox.socketPath);
		vi.stubEnv("PI_ONEDEV_DAEMON_LOG", sandbox.logPath);
		vi.stubEnv("PI_ONEDEV_TOKEN", "");
		vi.stubEnv("PI_ONEDEV_SERVER", "");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	beforeAll(async () => {
		sandbox = makeSandbox("w7-client-lifetime-");
		fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1, name: "alice" } }));
		writeConfig(
			sandbox.configPath,
			{ work: { server: fake.base, token: "tok-w7-lifetime-000000" } },
			"work"
		);
		// 真 import 扩展入口、真调默认导出：钩子接线只有这一条路。
		register({
			on: (event: string, handler: (e?: unknown, ctx?: unknown) => unknown) => {
				handlers.set(event, handler);
			},
			registerTool: () => undefined,
			registerCommand: () => undefined,
		} as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
	}, 60_000);

	afterAll(async () => {
		cleanupSandbox(sandbox);
		await fake?.close();
	});

	it("agent_settled ⇒ 工具建过的客户端连接已关闭（close() 可达）", async () => {
		expect(
			handlers.has("agent_settled"),
			"扩展没有注册 agent_settled：工具用完的客户端永远不会被关（close() 不可达）"
		).toBe(true);
		const cli = (await createClient(undefined)) as unknown as UdsOneDevClient;
		try {
			await cli.runtimeStatus();
			expect(cli.observation().connected).toBe(true);
			await handlers.get("agent_settled")?.({ type: "agent_settled" });
			expect(
				cli.observation().connected,
				"agent_settled 之后连接仍然活着：钩子没接上客户端注册表"
			).toBe(false);
		} finally {
			cli.close();
		}
	});

	it("session_shutdown ⇒ 同样关闭；重复触发幂等（不抛、不重复销毁）", async () => {
		expect(
			handlers.has("session_shutdown"),
			"扩展没有注册 session_shutdown：会话/进程收尾时没有关闭入口"
		).toBe(true);
		const cli = (await createClient(undefined)) as unknown as UdsOneDevClient;
		try {
			await cli.runtimeStatus();
			expect(cli.observation().connected).toBe(true);
			await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" });
			expect(cli.observation().connected).toBe(false);
			expect(() =>
				handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" })
			).not.toThrow();
		} finally {
			cli.close();
		}
	});

	it("真实 createClient → close() ⇒ 从在册集合摘除（liveClientCount 归零，不留着被二次关闭）", async () => {
		// r1 P1-4：旧用例只用替身 + 手工 `releaseLiveClient(s)` 模拟，从没走真实的 close()，
		// 于是 `close()` 里那行 `releaseLiveClient(this)` 删掉也全绿。判据钉在真实注册表计数上。
		const before = liveClientCount();
		const cli = (await createClient(undefined)) as unknown as UdsOneDevClient;
		expect(
			liveClientCount(),
			"工厂没有登记客户端：收尾钩子永远扫不到它（close() 因此不可达）"
		).toBe(before + 1);
		cli.close();
		expect(
			liveClientCount(),
			"close() 没有从在册集合摘除：已关闭对象滞留到下次 drain（计数失真 + 对死对象重复 close）"
		).toBe(before);
	});

	it("收尾失败不许静默：failed>0 必须经宿主通知面上报（且不阻断其余关闭）", async () => {
		// r1 P2-1：`closeAllLiveClients()` 返回 {closed, failed}，而唯一生产调用方不看返回值 ⇒
		// 生产上仍然静默。判据：一个 close() 抛错的客户端，必须在宿主 ui 上被点名。
		const notified: string[] = [];
		const ctx = { ui: { notify: (message: string) => notified.push(message) } };
		const bad = {
			close() {
				throw new Error("boom");
			},
		};
		const good = stubClient();
		registerLiveClient(bad);
		registerLiveClient(good);
		await handlers.get("agent_settled")?.({ type: "agent_settled" }, ctx);
		expect(good.calls, "一个客户端失败拖累了其余关闭").toBe(1);
		expect(
			notified.length,
			"failed>0 被静默吞掉：生产收尾看不到失败计数（live-clients 声称'不静默吞掉'但调用方丢弃了它）"
		).toBe(1);
		expect(notified[0]).toContain("1");
		expect(liveClientCount()).toBe(0);
	});

	it("收尾全部成功 ⇒ 不 notify（不制造噪声）", async () => {
		const notified: string[] = [];
		const ctx = { ui: { notify: (message: string) => notified.push(message) } };
		const good = stubClient();
		registerLiveClient(good);
		await handlers.get("agent_settled")?.({ type: "agent_settled" }, ctx);
		expect(good.calls).toBe(1);
		expect(notified).toEqual([]);
	});
});
