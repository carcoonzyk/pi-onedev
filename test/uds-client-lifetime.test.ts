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
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createClient } from "../src/client-factory.js";
import register from "../src/index.js";
import { OneDevError } from "../src/runtime/error.js";
import { UdsOneDevClient } from "../src/uds/client.js";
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
import { ACCOUNT, tempSocketPath } from "./support/uds-fixtures.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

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

describe("注册表：先摘再关，每条只关一次", () => {
	/** 替身客户端：记录自己被打了几次 close()。 */
	function stub(): { close(): void; calls: number } {
		const s = {
			calls: 0,
			close() {
				s.calls += 1;
			},
		};
		return s;
	}

	it("closeAllLiveClients 关掉全部在册客户端，重复调用是真实的零（幂等）", () => {
		const a = stub();
		const b = stub();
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
		const s = stub();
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
		const good = stub();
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
	const handlers = new Map<string, (event?: unknown) => unknown>();

	beforeAll(async () => {
		sandbox = makeSandbox("w7-client-lifetime-");
		fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1, name: "alice" } }));
		writeConfig(
			sandbox.configPath,
			{ work: { server: fake.base, token: "tok-w7-lifetime-000000" } },
			"work"
		);
		vi.stubEnv("PI_ONEDEV_CONFIG_FILE", sandbox.configPath);
		vi.stubEnv("PI_ONEDEV_SOCKET_PATH", sandbox.socketPath);
		vi.stubEnv("PI_ONEDEV_DAEMON_LOG", sandbox.logPath);
		vi.stubEnv("PI_ONEDEV_TOKEN", "");
		vi.stubEnv("PI_ONEDEV_SERVER", "");
		// 真 import 扩展入口、真调默认导出：钩子接线只有这一条路。
		register({
			on: (event: string, handler: (e?: unknown) => unknown) => {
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
});
