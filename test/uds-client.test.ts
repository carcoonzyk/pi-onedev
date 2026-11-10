/**
 * UDS 薄客户端 + 协议服务端骨架（pi-onedev#172）：真实 unix socket，不用 mock 传输。
 *
 * 覆盖本票点名的四类行为：
 *  1. 并发 4 请求 + 服务端乱序响应 ⇒ 每个请求拿到自己的结果（id 关联，不靠顺序）；
 *  2. 断连 ⇒ pending 全部 DAEMON_DISCONNECTED，且新请求可重新建连（不自动重放）；
 *  3. 取消 ⇒ AbortSignal -> cancel 帧 -> 服务端 handler 观测到 abort，客户端拿 CANCELLED；
 *  4. 超限 ⇒ 客户端与服务端**两侧**都结构化拒绝（不 OOM、不静默截断）。
 * 另加：握手/会话描述/运行状态委托、连接复用、客户端计量。
 */
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_BINARY_BYTES } from "../src/protocol/limits.js";
import { OneDevError } from "../src/runtime/error.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import {
	type HandlerResult,
	type ProtocolHandlers,
	type RuntimeStatus,
	createProtocolServer,
} from "../src/uds/server.js";
import {
	ACCOUNT,
	abortableDelay,
	causeOf,
	tempSocketPath,
	waitFor,
} from "./support/uds-fixtures.js";

interface Seen {
	op: string;
	path?: string;
	aborted: boolean;
	done: boolean;
}

interface Harness {
	socketPath: string;
	server: Awaited<ReturnType<typeof createProtocolServer>>;
	seen: Seen[];
	/** 服务端**完成顺序**（响应乱序的判据在这个数组上，而不是注册顺序）。 */
	completed: string[];
	cleanup: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
const clients: UdsOneDevClient[] = [];

afterEach(async () => {
	for (const cli of clients.splice(0)) cli.close();
	for (const fn of cleanups.splice(0)) await fn();
});

/** 真实 socket 服务端 + 可观测 handler（记录每个请求是否被 abort、是否跑完）。 */
async function startHarness(prefix: string, major?: number): Promise<Harness> {
	const tmp = tempSocketPath(prefix);
	const seen: Seen[] = [];
	const completed: string[] = [];
	const track = (op: string, signal: AbortSignal | undefined, path?: string): Seen => {
		const rec: Seen = { op, aborted: false, done: false, ...(path === undefined ? {} : { path }) };
		seen.push(rec);
		signal?.addEventListener("abort", () => {
			rec.aborted = true;
		});
		return rec;
	};
	const handlers: ProtocolHandlers = {
		async me(_account, signal) {
			const rec = track("me", signal);
			await abortableDelay(20, signal);
			rec.done = true;
			return { id: 1, name: "alice" };
		},
		async request(_account, spec, signal): Promise<HandlerResult> {
			const rec = track("request", signal, spec.path);
			await abortableDelay(spec.path === "/slow" ? 80 : 5, signal);
			rec.done = true;
			completed.push(spec.path);
			// 路径优先于 binary 期望：/huge-binary 要覆盖的是"服务端产出超限"这条路径。
			if (spec.path === "/huge-binary") return { binary: new Uint8Array(MAX_BINARY_BYTES + 1) };
			if (spec.binary)
				return { binary: new Uint8Array([1, 2, 3, 4]), contentType: "application/octet-stream" };
			return {
				body: {
					path: spec.path,
					method: spec.method,
					query: spec.query ?? null,
					body: spec.body ?? null,
				},
			};
		},
		async invalidate(account) {
			track("invalidate", undefined);
			return { invalidated: account.selection.accountName };
		},
		async status(facts): Promise<RuntimeStatus> {
			track("status", undefined);
			return { ...facts, detail: { ready: true } };
		},
	};
	const server = await createProtocolServer({
		socketPath: tmp.socketPath,
		instanceId: "test-instance",
		serverVersion: "0.1.0-test",
		handlers,
		...(major === undefined ? {} : { protocolMajor: major }),
	});
	const h: Harness = {
		socketPath: tmp.socketPath,
		server,
		seen,
		completed,
		cleanup: async () => {
			await server.close();
			tmp.cleanup();
		},
	};
	cleanups.push(h.cleanup);
	return h;
}

function connect(h: Harness): UdsOneDevClient {
	const cli = new UdsOneDevClient({ socketPath: h.socketPath, account: ACCOUNT });
	clients.push(cli);
	return cli;
}

describe("uds client: 并发与 id 关联（响应顺序任意）", () => {
	it("并发 4 请求 + 服务端乱序完成 ⇒ 每个请求拿到自己的结果", async () => {
		const h = await startHarness("pi-onedev-w2-conc-");
		const cli = connect(h);
		const paths = ["/slow", "/a", "/b", "/c"];
		const results = await Promise.all(
			paths.map((p) => cli.get<{ path: string; method: string }>(p))
		);
		expect(results.map((r) => r.path)).toEqual(paths);
		// 服务端真的乱序跑完（/slow 最后完成），不是碰巧按序。
		expect(h.completed[0]).not.toBe("/slow");
		expect(h.completed[h.completed.length - 1]).toBe("/slow");
	});

	it("连接复用：两个顺序请求只建立一条 UDS 连接", async () => {
		const h = await startHarness("pi-onedev-w2-keep-");
		const cli = connect(h);
		await cli.get("/a");
		await cli.get("/b");
		expect(h.server.connectionCount()).toBe(1);
	});
});

describe("uds client: 断连（DAEMON_DISCONNECTED，不自动重放）", () => {
	it("daemon 断开时 pending 全部 DAEMON_DISCONNECTED；新请求重新建连成功", async () => {
		const h = await startHarness("pi-onedev-w2-drop-");
		const cli = connect(h);
		await cli.get("/warmup");
		const inflight = cli.get("/slow");
		await waitFor(() => h.seen.some((s) => s.path === "/slow"));
		h.server.dropConnections("test: daemon restart");
		await expect(inflight).rejects.toSatisfy(
			(err: unknown) => causeOf(err)?.code === "DAEMON_DISCONNECTED"
		);
		// 断连不是重放：/slow 只被服务端看到一次（新请求是新的调用，不是旧调用的重试）。
		expect(h.seen.filter((s) => s.path === "/slow")).toHaveLength(1);
		const after = await cli.get<{ path: string }>("/after");
		expect(after.path).toBe("/after");
		expect(h.server.connectionCount()).toBe(1);
	});

	it("连接入口可注入（W3 的 ensureDaemon 接管位）：自定义 connect 被真实调用", async () => {
		const h = await startHarness("pi-onedev-w2-inject-");
		let calls = 0;
		const cli = new UdsOneDevClient({
			socketPath: h.socketPath,
			account: ACCOUNT,
			connect: (socketPath) => {
				calls += 1;
				return net.connect(socketPath);
			},
		});
		clients.push(cli);
		await cli.get("/a");
		await cli.get("/b");
		expect(calls).toBe(1);
	});
});

describe("uds client: 取消链（AbortSignal -> cancel 帧 -> 服务端 AbortController）", () => {
	it("取消在途请求：服务端观测到 abort，客户端拿 CANCELLED（且说明写操作可能已执行）", async () => {
		const h = await startHarness("pi-onedev-w2-cancel-");
		const cli = connect(h);
		const ac = new AbortController();
		const inflight = cli.request("POST", "/slow", { signal: ac.signal, body: { title: "x" } });
		await waitFor(() => h.seen.some((s) => s.path === "/slow"));
		ac.abort();
		const err = await inflight.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OneDevError);
		expect(causeOf(err)?.code).toBe("CANCELLED");
		expect((err as OneDevError).message).toMatch(/cancel/i);
		expect((err as OneDevError).message).toMatch(/executed/i);
		await waitFor(() => h.seen.some((s) => s.path === "/slow" && s.aborted));
		expect(h.seen.find((s) => s.path === "/slow")?.done).toBe(false);
	});

	it("已取消（尚未发出）的调用：一帧都不发，服务端零观测", async () => {
		const h = await startHarness("pi-onedev-w2-precancel-");
		const cli = connect(h);
		const ac = new AbortController();
		ac.abort();
		const err = await cli.request("POST", "/never", { signal: ac.signal }).catch((e: unknown) => e);
		expect(causeOf(err)?.code).toBe("CANCELLED");
		await new Promise((r) => setTimeout(r, 30));
		expect(h.seen.filter((s) => s.path === "/never")).toHaveLength(0);
	});

	it("取消隔离：一个 me 订阅者取消不影响另一个（每个 RPC 自己的 controller）", async () => {
		const h = await startHarness("pi-onedev-w2-iso-");
		const cli = connect(h);
		const ac = new AbortController();
		const first = cli.me(ac.signal);
		const second = cli.me();
		await waitFor(() => h.seen.filter((s) => s.op === "me").length === 2);
		ac.abort();
		expect(causeOf(await first.catch((e: unknown) => e))?.code).toBe("CANCELLED");
		expect((await second).name).toBe("alice");
		await waitFor(() => h.seen.filter((s) => s.op === "me" && s.aborted).length === 1);
		expect(h.seen.filter((s) => s.op === "me" && s.done)).toHaveLength(1);
	});
});

describe("uds client: 二进制与限额（两侧都拒，不 OOM）", () => {
	it("二进制往返：显式 base64 字段，客户端解码为 ArrayBuffer 并保字节", async () => {
		const h = await startHarness("pi-onedev-w2-bin-");
		const cli = connect(h);
		const buf = (await cli.request("GET", "/bin", { binary: true })) as ArrayBuffer;
		expect(new Uint8Array(buf)).toEqual(new Uint8Array([1, 2, 3, 4]));
	});

	it("客户端拒超限二进制请求体：结构化 PROTOCOL_VIOLATION，且服务端零观测", async () => {
		const h = await startHarness("pi-onedev-w2-binreq-");
		const cli = connect(h);
		const tooBig = new Uint8Array(MAX_BINARY_BYTES + 1);
		const err = await cli
			.request("POST", "/attachments", { body: tooBig, contentType: "application/octet-stream" })
			.catch((e: unknown) => e);
		expect(causeOf(err)?.code).toBe("PROTOCOL_VIOLATION");
		expect(h.seen.filter((s) => s.op === "request")).toHaveLength(0);
	});

	it("服务端拒超限二进制响应：结构化 PROTOCOL_VIOLATION 而不是巨型帧或崩溃", async () => {
		const h = await startHarness("pi-onedev-w2-binres-");
		const cli = connect(h);
		const err = await cli.request("GET", "/huge-binary", { binary: true }).catch((e: unknown) => e);
		expect(causeOf(err)?.code).toBe("PROTOCOL_VIOLATION");
	});
});

describe("uds client: 握手 / 会话描述 / 运行状态 / 计量", () => {
	it("未知 major：客户端拒绝继续（DAEMON_INCOMPATIBLE，不静默降级）", async () => {
		const h = await startHarness("pi-onedev-w2-major-", 2);
		const cli = connect(h);
		const err = await cli.get("/anything").catch((e: unknown) => e);
		expect(causeOf(err)?.code).toBe("DAEMON_INCOMPATIBLE");
		// 不降级：一个请求帧都没到 handler。
		expect(h.seen.filter((s) => s.op === "request")).toHaveLength(0);
	});

	it("session.describe 返回非秘密会话描述（sessionKey + 能力表 + 版本）", async () => {
		const h = await startHarness("pi-onedev-w2-desc-");
		const cli = connect(h);
		const desc = await cli.describeSession();
		expect(desc.protocolMajor).toBe(1);
		expect(desc.account).toEqual(ACCOUNT);
		expect(desc.sessionKey).toMatch(/^acct_[0-9a-f]{16}$/);
		expect(desc.capabilities).toContain("request.binary.base64");
		expect(desc.capabilities).toContain("cancel");
	});

	it("runtime.status / session.invalidate 全部委托注入的 handler", async () => {
		const h = await startHarness("pi-onedev-w2-status-");
		const cli = connect(h);
		const status = (await cli.runtimeStatus()) as RuntimeStatus;
		expect(status.instanceId).toBe("test-instance");
		expect(status.serverVersion).toBe("0.1.0-test");
		expect(status.protocolMajor).toBe(1);
		expect(status.detail).toEqual({ ready: true });
		const invalidated = await cli.invalidateSession();
		expect(invalidated).toEqual({ invalidated: "work" });
		expect(h.seen.map((s) => s.op)).toEqual(["status", "invalidate"]);
	});

	it("客户端计量：requests/latencyMs 真实记 RPC；credential/me 沿用 W1 形状（daemon 侧账，W3 接线）", async () => {
		const h = await startHarness("pi-onedev-w2-metrics-");
		// 计量桶按 server|account 进程级共享（W1 事实）：本用例用**唯一账号名**起算，
		// 否则同文件其他用例的 RPC 会串进这份账（那才是"数字来源不清"）。
		const cli = new UdsOneDevClient({
			socketPath: h.socketPath,
			account: {
				...ACCOUNT,
				selection: { kind: "explicit", accountName: "metrics-only" },
				login: "metrics-only",
			},
		});
		clients.push(cli);
		expect(cli.accountName).toBe("metrics-only");
		await cli.get("/a");
		await cli.get("/b");
		const snap = cli.metricsSnapshot();
		expect(snap.account).toBe("metrics-only");
		expect(snap.server).toBe("https://www.onedev.test");
		expect(snap.requests.total).toBe(2);
		expect(snap.requests.byMethod).toEqual({ GET: 2 });
		expect(snap.latencyMs.count).toBe(2);
		expect(snap.latencyMs.last).toBeGreaterThanOrEqual(0);
		expect(snap.credentialResolutions).toBe(0);
		expect(snap.me).toEqual({ upstreamAttempts: 0, upstreamOk: 0, cacheHits: 0 });
		expect(snap.connections.source).toBe("undici:client:connected");
		expect(cli.mask("anything alice")).toBe("anything alice");
	});
});
