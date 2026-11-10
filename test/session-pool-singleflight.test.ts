/**
 * 账号代际的 me single-flight、池所有权与背压（pi-onedev#174；决议 #168 §1/§3）。
 *
 * 判据是**上游真的被调用了几次** + **vault 真的被调了几次** + **池自己报的真实事实**，
 * 不是"客户端返回了同一个对象"。所有上游都是真实本地 HTTP 服务器。
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createPool } from "../src/daemon/pool.js";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import type { OneDevError } from "../src/runtime/error.js";
import type { HttpTransport } from "../src/runtime/transport.js";
import { createSessionHandlers } from "../src/sessions/handlers.js";
import { SessionStore } from "../src/sessions/store.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import { type ProtocolHandlers, createProtocolServer } from "../src/uds/server.js";
import {
	type Sandbox,
	cleanupSandbox,
	makeSandbox,
	startFakeOneDev,
	writeConfig,
} from "./support/daemon-harness.js";
import { tempSocketPath, waitFor } from "./support/uds-fixtures.js";

const BOXES: Sandbox[] = [];
const STORES: SessionStore[] = [];
const CLOSERS: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	// 先关池再关服务器：池不关，服务端的 socket 还在，server.close() 会一直等。
	for (const store of STORES.splice(0)) await store.disposeAll();
	for (const fn of CLOSERS.splice(0).reverse()) await fn();
	for (const box of BOXES.splice(0)) cleanupSandbox(box);
});

function sandbox(prefix: string): Sandbox {
	const sb = makeSandbox(prefix);
	BOXES.push(sb);
	return sb;
}

function descriptor(sb: Sandbox, server: string, name = "work"): AccountDescriptor {
	return {
		configPath: sb.configPath,
		selection: { kind: "explicit", accountName: name },
		server,
		login: name,
		credential: { kind: "vaultKey", vaultKey: `onedev:${name}` },
	};
}

/** 计数用的 vault：每次真实解析 +1（凭证只应在换代时解析）。 */
function countingVault(): { fetcher: (key: string) => Promise<string>; calls: () => number } {
	let calls = 0;
	return {
		fetcher: async () => {
			calls += 1;
			return `vault-secret-${String(calls).padStart(8, "0")}`;
		},
		calls: () => calls,
	};
}

function meHits(fake: { requests: Array<{ path: string }> }): number {
	return fake.requests.filter((r) => r.path.endsWith("/users/me")).length;
}

function causeOf(err: unknown): { code?: string; attempts?: number } {
	return (err as OneDevError).cause ?? {};
}

function makeStore(
	sb: Sandbox,
	fake: { base: string },
	extra: ConstructorParameters<typeof SessionStore>[0] = {}
): { store: SessionStore; vaultCalls: () => number } {
	const vault = countingVault();
	writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "onedev:work" } }, "work");
	const store = new SessionStore({ env: {}, fetcher: vault.fetcher, ...extra });
	STORES.push(store);
	return { store, vaultCalls: vault.calls };
}

describe("guard: 同代 me single-flight（同代 N 并发 ⇒ 上游 1、vault 1）", () => {
	it("8 个并发 me 合并成一次上游身份请求与一次凭证解析", async () => {
		const sb = sandbox("w4-flight-");
		const fake = await startFakeOneDev((req) =>
			req.path.endsWith("/users/me")
				? { status: 200, body: { id: 7, name: "flight-user" }, delayMs: 120 }
				: { status: 200, body: { ok: true } }
		);
		CLOSERS.push(() => fake.close());
		const { store, vaultCalls } = makeStore(sb, fake);
		const desc = descriptor(sb, fake.base);

		const admissions = await Promise.all(Array.from({ length: 8 }, () => store.admit(desc)));
		const users = await Promise.all(admissions.map((a) => a.client.me()));
		for (const a of admissions) a.release();

		expect(new Set(users.map((u) => (u as { id: number }).id)).size).toBe(1);
		expect(meHits(fake)).toBe(1);
		expect(vaultCalls()).toBe(1);
		expect(store.snapshot()[0]?.me).toEqual({ upstreamAttempts: 1, upstreamOk: 1, cacheHits: 0 });
	});

	it("失败不缓存：所有订阅者收到同一个失败对象；恢复后再次请求成功且计数正确", async () => {
		const sb = sandbox("w4-flight-fail-");
		let failing = true;
		const fake = await startFakeOneDev((req) => {
			if (!req.path.endsWith("/users/me")) return { status: 200, body: { ok: true } };
			return failing
				? { status: 500, body: { error: "boom" }, delayMs: 80 }
				: { status: 200, body: { id: 9, name: "recovered" } };
		});
		CLOSERS.push(() => fake.close());
		const { store } = makeStore(sb, fake);
		const desc = descriptor(sb, fake.base);

		const admissions = await Promise.all(Array.from({ length: 8 }, () => store.admit(desc)));
		const settled = await Promise.allSettled(admissions.map((a) => a.client.me()));
		for (const a of admissions) a.release();
		expect(settled.every((s) => s.status === "rejected")).toBe(true);
		const reasons = settled.map((s) => (s as PromiseRejectedResult).reason);
		// 同一结构化失败：**同一个错误实例**（不是八份措辞接近的副本）。
		expect(new Set(reasons).size).toBe(1);
		expect(causeOf(reasons[0]).code).toBe("HTTP_STATUS");
		expect(meHits(fake)).toBe(1);
		expect(store.snapshot()[0]?.me).toEqual({ upstreamAttempts: 1, upstreamOk: 0, cacheHits: 0 });

		failing = false;
		const again = await store.admit(desc);
		const user = await again.client.me();
		again.release();
		expect((user as { name: string }).name).toBe("recovered");
		expect(meHits(fake)).toBe(2);
		expect(store.snapshot()[0]?.me).toEqual({ upstreamAttempts: 2, upstreamOk: 1, cacheHits: 0 });
	});

	it("单个订阅者取消只退订：其他订阅者仍拿到身份，上游只被打了 1 次", async () => {
		const sb = sandbox("w4-flight-cancel-");
		const fake = await startFakeOneDev((req) =>
			req.path.endsWith("/users/me")
				? { status: 200, body: { id: 3, name: "survivor" }, delayMs: 250 }
				: { status: 200, body: { ok: true } }
		);
		CLOSERS.push(() => fake.close());
		const { store } = makeStore(sb, fake);
		const desc = descriptor(sb, fake.base);
		const a1 = await store.admit(desc);
		const a2 = await store.admit(desc);

		const ac = new AbortController();
		const aborted = a1.client.me(ac.signal).catch((err: unknown) => err);
		// 🔴 轮 3 / W-1：幸存者的结果先**落成数据**再断言。病史：m6 把 me-flight 的
		// `subscribers === 0` 松成 `<= 1` 时，`await survivor` 直接抛出共享上游被取消的
		// OneDevError —— 红点落在错误的**构造点**（transport-failure.ts），读起来像"红在
		// 无关位置"。这里让红点必须落在本断言行上，判据与"隔离被破坏"同轴。
		const survivor = a2.client.me().then(
			(user) => ({ ok: true as const, user: user as { name: string } }),
			(err: unknown) => ({ ok: false as const, err })
		);
		await waitFor(() => meHits(fake) === 1);
		ac.abort();
		const err = await aborted;
		expect(causeOf(err).code).toBe("CANCELLED");
		const outcome = await survivor;
		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.user.name).toBe("survivor");
		} else {
			// 只有回归/变异才会走到这里：把"幸存者被误取消"点成病因，而不是让它冒充异常。
			expect(causeOf(outcome.err).code).not.toBe("CANCELLED");
		}
		a1.release();
		a2.release();
		expect(meHits(fake)).toBe(1);
		expect(store.snapshot()[0]?.me).toEqual({ upstreamAttempts: 1, upstreamOk: 1, cacheHits: 0 });
	});

	it("最后一个订阅者离开 ⇒ 共享上游真的被取消（服务端观测到提前关闭）", async () => {
		const sb = sandbox("w4-flight-last-");
		const hits: Array<{ closedEarly: boolean }> = [];
		const wire = http.createServer((_req, res) => {
			const hit = { closedEarly: false };
			hits.push(hit);
			res.on("close", () => {
				if (!res.writableEnded) hit.closedEarly = true;
			});
		});
		await new Promise<void>((r) => wire.listen(0, "127.0.0.1", r));
		CLOSERS.push(() => new Promise<void>((r) => wire.close(() => r())));
		const base = `http://127.0.0.1:${String((wire.address() as AddressInfo).port)}`;
		const { store } = makeStore(sb, { base });
		const desc = descriptor(sb, base);
		const admission = await store.admit(desc);
		const ac = new AbortController();
		const inflight = admission.client.me(ac.signal).catch((err: unknown) => err);
		await waitFor(() => hits.length === 1);
		ac.abort();
		expect(causeOf(await inflight).code).toBe("CANCELLED");
		admission.release();
		await waitFor(() => hits[0]?.closedEarly === true);
		expect(hits).toHaveLength(1);
	});
});

describe("guard: 背压与池所有权（RUNTIME_BUSY / 代际回收）", () => {
	async function gatedWire(): Promise<{
		base: string;
		paths: string[];
		release(): void;
		close(): Promise<void>;
	}> {
		const gates: Array<() => void> = [];
		const paths: string[] = [];
		const server = http.createServer((req, res) => {
			paths.push(new URL(req.url ?? "/", "http://w").pathname);
			gates.push(() => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		return {
			base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
			paths,
			release: () => {
				for (const open of gates.splice(0)) open();
			},
			close: () => new Promise<void>((r) => server.close(() => r())),
		};
	}

	it("饱和 ⇒ 超额请求得 RUNTIME_BUSY（不是超时、不是无限排队）", async () => {
		const sb = sandbox("w4-busy-");
		const wire = await gatedWire();
		CLOSERS.push(() => wire.close());
		const { store } = makeStore(sb, wire, {
			poolOptions: { maxActive: 1, maxQueue: 0, waitBudgetMs: 2000 },
		});
		const desc = descriptor(sb, wire.base);
		const a1 = await store.admit(desc);
		const a2 = await store.admit(desc);
		const first = a1.client.get("/slow");
		await waitFor(() => wire.paths.length === 1);
		const rejected = await a2.client.get("/slow").catch((err: unknown) => err);
		expect(causeOf(rejected)).toMatchObject({ code: "RUNTIME_BUSY", attempts: 0 });
		wire.release();
		await first;
		a1.release();
		a2.release();
		expect(wire.paths).toHaveLength(1);
		expect(store.snapshot()[0]?.pool?.busyRejections).toBe(1);
	});

	it("换代：旧代池已关且不再接新请求，新代用新池（回收幂等）", async () => {
		const sb = sandbox("w4-rotate-");
		const fake = await startFakeOneDev((req) =>
			req.path.endsWith("/users/me")
				? { status: 200, body: { id: 1, name: "u" } }
				: { status: 200, body: { ok: true } }
		);
		CLOSERS.push(() => fake.close());
		const transports: HttpTransport[] = [];
		const vault = countingVault();
		writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "onedev:work" } }, "work");
		const store = new SessionStore({
			env: {},
			fetcher: vault.fetcher,
			transport: () => {
				const t = createPool({ env: {} });
				transports.push(t);
				return t;
			},
		});
		STORES.push(store);
		const desc = descriptor(sb, fake.base);
		const a1 = await store.admit(desc);
		await a1.client.get("/x");
		a1.release();
		expect(transports).toHaveLength(1);

		// 配置换代（新 vaultKey ⇒ 新指纹）⇒ 新一代 + 新池。
		writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "onedev:work2" } }, "work");
		const a2 = await store.admit(desc);
		await a2.client.get("/x");
		expect(transports).toHaveLength(2);
		expect(transports[0]?.stats().closed).toBe(true);
		expect(transports[1]?.stats().closed).toBe(false);

		// 旧代不得接新请求：旧 client 的请求被本代已关闭的池拒绝。
		const stale = await a1.client.get("/x").catch((err: unknown) => err);
		expect(causeOf(stale).code).toBe("RUNTIME_BUSY");
		a2.release();
		await expect(transports[0]?.close()).resolves.toBeUndefined();
	});

	it("daemon 侧快照带上真队列与真建连（doctor 的输入不是恒 0）", async () => {
		const sb = sandbox("w4-snapshot-");
		const fake = await startFakeOneDev((req) =>
			req.path.endsWith("/slow")
				? { status: 200, body: { ok: true }, delayMs: 120 }
				: { status: 200, body: { id: 1, name: "u" } }
		);
		CLOSERS.push(() => fake.close());
		// 队列必须真的被撑满才看得到真值：活动上限压到 2，9 个并发 ⇒ 7 个排队。
		const { store } = makeStore(sb, fake, { poolOptions: { maxActive: 2 } });
		const desc = descriptor(sb, fake.base);
		const admissions = await Promise.all(Array.from({ length: 9 }, () => store.admit(desc)));
		await Promise.all(admissions.map((a) => a.client.get("/slow")));
		for (const a of admissions) a.release();
		const snap = store.snapshot()[0];
		expect(snap?.queue.maxWaiting).toBeGreaterThanOrEqual(1);
		expect(snap?.queue.waitMsTotal).toBeGreaterThan(0);
		expect(snap?.pool?.connects).toBeGreaterThanOrEqual(1);
		expect(snap?.pool?.upstreamRequests).toBeGreaterThanOrEqual(9);
	});
});

describe("guard: 两个 UDS 客户端共享同一代（同账号共享，不同账号隔离）", () => {
	it("同账号两客户端：me 只打一次上游；不同账号各自打自己的服务器", async () => {
		const sb = sandbox("w4-uds-share-");
		const fakeA = await startFakeOneDev((req) =>
			req.path.endsWith("/users/me")
				? { status: 200, body: { id: 11, name: "a" }, delayMs: 60 }
				: { status: 200, body: { ok: true } }
		);
		const fakeB = await startFakeOneDev((req) =>
			req.path.endsWith("/users/me")
				? { status: 200, body: { id: 22, name: "b" } }
				: { status: 200, body: { ok: true } }
		);
		CLOSERS.push(() => fakeA.close());
		CLOSERS.push(() => fakeB.close());
		const vault = countingVault();
		writeConfig(
			sb.configPath,
			{
				work: { server: fakeA.base, vaultKey: "onedev:work" },
				other: { server: fakeB.base, vaultKey: "onedev:other" },
			},
			"work"
		);
		const store = new SessionStore({ env: {}, fetcher: vault.fetcher });
		STORES.push(store);
		const handlers: ProtocolHandlers = createSessionHandlers(store, () => ({
			connections: 0,
			activeRequests: 0,
		}));
		const tmp = tempSocketPath("pi-onedev-w4-share-");
		const proto = await createProtocolServer({
			socketPath: tmp.socketPath,
			instanceId: "w4-share",
			serverVersion: "0.1.0-test",
			handlers,
		});
		CLOSERS.push(async () => {
			await proto.close();
			tmp.cleanup();
		});
		const descA = descriptor(sb, fakeA.base, "work");
		const cliA1 = new UdsOneDevClient({ socketPath: tmp.socketPath, account: descA });
		const cliA2 = new UdsOneDevClient({ socketPath: tmp.socketPath, account: descA });
		const cliB = new UdsOneDevClient({
			socketPath: tmp.socketPath,
			account: descriptor(sb, fakeB.base, "other"),
		});
		CLOSERS.push(() => cliA1.close());
		CLOSERS.push(() => cliA2.close());
		CLOSERS.push(() => cliB.close());

		const [ua, ub] = await Promise.all([cliA1.me(), cliA2.me()]);
		expect((ua as { id: number }).id).toBe((ub as { id: number }).id);
		expect(meHits(fakeA)).toBe(1);
		// 不同账号不共享：各自打自己的服务器，各自一代。
		const other = await cliB.me();
		expect((other as { id: number }).id).toBe(22);
		expect(meHits(fakeB)).toBe(1);
		expect(meHits(fakeA)).toBe(1);

		const status = await cliA1.runtimeStatus();
		const sessions = (
			status.detail as { sessions: Array<{ login: string; pool?: { connects: number } }> }
		).sessions;
		expect(sessions.map((s) => s.login).sort()).toEqual(["other", "work"]);
		expect(sessions.every((s) => (s.pool?.connects ?? 0) >= 1)).toBe(true);
	});
});
