/**
 * 代际回收的诊断接线（pi-onedev#174 裁决 A：「同步 dispose → 幂等异步清理、**失败留诊断**」）。
 *
 * ---------------------------------------------------------------------------
 * 这条守卫为什么必须存在（reviewer 第 1 轮 P1-1）
 * ---------------------------------------------------------------------------
 * 池的关闭失败只有一条投递路径：`pool.onEvent('close-error')` → `SessionStore` → daemon 的
 * `DiagnosticLogger`。上一层实现把诊断只接到 `createPool({onEvent})`，**生产唯一的 createPool
 * 调用**（store 的默认工厂）与 `startDaemon` 的 `new SessionStore(...)` 都没传，
 * `disposeIfDrained` 又 `.catch(() => {})` —— 于是生产路径上 `agent.close()` 失败或超宽限
 * destroy 全程零诊断，而代码注释宣称「由它自己的 onEvent 留诊断（不静默）」。注释与事实相反。
 *
 * 本文件把那条链当**行为**钉住，而不是当注释：
 *   1. 注入端口 `close()` reject ⇒ 诊断被记录（含作用域/代际）+ snapshot 计数可见；
 *   2. `disposeAll()` 逐代上报（不是 Promise.all 一吞了之），且自身不抛；
 *   3. **真** `createPool()` 超 `closeGraceMs` destroy ⇒ 诊断含超时与 destroy 事实
 *      （证明 store 的默认工厂把 pool 的 onEvent 真的接了出去，不是只接了注入端口）。
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import type { HttpTransport, PoolStats } from "../src/runtime/transport.js";
import type { SessionDiagnostic } from "../src/sessions/model.js";
import { SessionStore } from "../src/sessions/store.js";
import {
	type Sandbox,
	cleanupSandbox,
	makeSandbox,
	startFakeOneDev,
	writeConfig,
} from "./support/daemon-harness.js";
import { waitFor } from "./support/uds-fixtures.js";

const BOXES: Sandbox[] = [];
const STORES: SessionStore[] = [];
const CLOSERS: Array<() => void | Promise<void>> = [];

afterEach(async () => {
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

function zeroStats(): PoolStats {
	return {
		activeRequests: 0,
		waiting: 0,
		maxWaiting: 0,
		waitMsTotal: 0,
		upstreamRequests: 0,
		retries: 0,
		busyRejections: 0,
		connects: 0,
		closed: true,
	};
}

/** 一个 close() 必定违约的端口（模拟「注入端口违约」这一类真实故障）。 */
function failingTransport(reason: string): HttpTransport {
	return {
		fetch: () => Promise.reject(new Error("failingTransports never serve requests")),
		stats: zeroStats,
		close: () => Promise.reject(new Error(reason)),
	};
}

/**
 * 一个 **close() 同步 throw** 的端口（轮 3 / P2-2 的真实形态）。
 *
 * 端口契约写的是"close() 幂等、不抛"，但契约不是运行时保证：注入端口、替身、
 * 甚至未来换实现都可能同步抛。`transport.close().then(onOk, onErr)` 只接 reject，
 * 接不住同步 throw —— 那会让 disposeAll() 自己抛（违反它"自身不抛"的契约），
 * 并且诊断一条都不留。
 */
function throwingTransport(message: string): HttpTransport {
	return {
		fetch: () => Promise.reject(new Error("throwingTransports never serve requests")),
		stats: zeroStats,
		close: () => {
			throw new Error(message);
		},
	};
}

function countingVault(): (key: string) => Promise<string> {
	let calls = 0;
	return async () => {
		calls += 1;
		return `vault-secret-${String(calls).padStart(8, "0")}`;
	};
}

async function hangingWire(): Promise<{
	base: string;
	hits: () => number;
	close(): Promise<void>;
}> {
	let hits = 0;
	const server = http.createServer(() => {
		// 永不回包：让 agent.close() 真的等到宽限超时。
		hits += 1;
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return {
		base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
		hits: () => hits,
		close: () =>
			new Promise<void>((r) => {
				server.closeAllConnections();
				server.close(() => r());
			}),
	};
}

describe("guard: 代际回收的诊断（裁决 A「失败留诊断」）", () => {
	it("注入端口 close() 违约 ⇒ 诊断被记录（scopeKey + 代际 + 原因），snapshot 计数可见", async () => {
		const sb = sandbox("w4-diag-fail-");
		const fake = await startFakeOneDev(() => ({ status: 200, body: { ok: true } }));
		CLOSERS.push(() => fake.close());
		writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "onedev:work" } }, "work");
		const diags: SessionDiagnostic[] = [];
		const store = new SessionStore({
			env: {},
			fetcher: countingVault(),
			transport: () => failingTransport("close boom"),
			onDiagnostic: (diag) => diags.push(diag),
		});
		STORES.push(store);
		const desc = descriptor(sb, fake.base);

		const a1 = await store.admit(desc);
		const scopeKey = store.snapshot()[0]?.scopeKey;
		a1.release();
		// 显式失效 = 无条件换代 ⇒ 旧代排空后回收 ⇒ 端口 close() 违约。
		await store.invalidate(desc);
		await waitFor(() => diags.length === 1);

		expect(diags[0]).toMatchObject({ kind: "pool-close-error", scopeKey, generation: 1 });
		expect(diags[0]?.detail).toContain("close boom");
		// 失败不是只进日志：scope 的计数也在快照里（doctor 的只读输入，不是自由文本）。
		expect(store.snapshot()[0]?.closeFailures).toBe(1);
	});

	it("disposeAll() 逐代上报（不同作用域各一条），且自身不抛（幂等清理不是「假装成功」）", async () => {
		const sb = sandbox("w4-diag-all-");
		const fakeA = await startFakeOneDev(() => ({ status: 200, body: { ok: true } }));
		const fakeB = await startFakeOneDev(() => ({ status: 200, body: { ok: true } }));
		CLOSERS.push(() => fakeA.close());
		CLOSERS.push(() => fakeB.close());
		writeConfig(
			sb.configPath,
			{
				work: { server: fakeA.base, vaultKey: "onedev:work" },
				other: { server: fakeB.base, vaultKey: "onedev:other" },
			},
			"work"
		);
		const diags: SessionDiagnostic[] = [];
		// 诊断回调发生时**作用域还在表内**吗？这是 P2-1 的判别点：doctor 的
		// `closeFailures` 只能从 snapshot 读，计数若发生在 scopes.clear() 之后，
		// 快照就永远是 0（诊断照记、计数丢失 ⇒ 两本账互相矛盾）。
		const countsAtDiagnostic: number[] = [];
		const holder: { store?: SessionStore } = {};
		const store = new SessionStore({
			env: {},
			fetcher: countingVault(),
			transport: () => failingTransport("disposeAll boom"),
			onDiagnostic: (diag) => {
				diags.push(diag);
				const snap = holder.store?.snapshot() ?? [];
				countsAtDiagnostic.push(snap.reduce((n, s) => n + s.closeFailures, 0));
			},
		});
		holder.store = store;
		STORES.push(store);

		const a1 = await store.admit(descriptor(sb, fakeA.base, "work"));
		const a2 = await store.admit(descriptor(sb, fakeB.base, "other"));
		a1.release();
		a2.release();
		await expect(store.disposeAll()).resolves.toBeUndefined();

		expect(diags).toHaveLength(2);
		expect(new Set(diags.map((d) => d.scopeKey)).size).toBe(2);
		expect(diags.every((d) => d.detail.includes("disposeAll boom"))).toBe(true);
		// 🔴 P2-1（轮 3）：shutdown 路径的 close 失败必须**计数**，且计数在诊断发生的
		// 那一刻就可被 snapshot 观测到（1 → 2，两个作用域各 +1）。
		// 病史：disposeAll 先 scopes.clear() 再 await ⇒ 上报按 scopeKey 查不到作用域 ⇒
		// 诊断两条、快照计数 0（prod-evidence-r2.json 的 2 条诊断 vs closeFailures 1 同源）。
		expect(countsAtDiagnostic).toEqual([1, 2]);
		// 清理后再调仍然安全（幂等）。
		await expect(store.disposeAll()).resolves.toBeUndefined();
		expect(diags).toHaveLength(2);
	});

	it("注入端口 close() 同步 throw ⇒ 同样留诊断与计数，disposeAll 自身不抛（P2-2）", async () => {
		const sb = sandbox("w4-diag-throw-");
		const fake = await startFakeOneDev(() => ({ status: 200, body: { ok: true } }));
		CLOSERS.push(() => fake.close());
		writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "onedev:work" } }, "work");
		const diags: SessionDiagnostic[] = [];
		const counts: number[] = [];
		const holder: { store?: SessionStore } = {};
		const store = new SessionStore({
			env: {},
			fetcher: countingVault(),
			transport: () => throwingTransport("close threw boom"),
			onDiagnostic: (diag) => {
				diags.push(diag);
				counts.push((holder.store?.snapshot() ?? []).reduce((n, s) => n + s.closeFailures, 0));
			},
		});
		holder.store = store;
		STORES.push(store);

		const admission = await store.admit(descriptor(sb, fake.base));
		admission.release();
		// 判据一：同步 throw 不得穿透 disposeAll（它宣称"自身不抛"）。
		await expect(store.disposeAll()).resolves.toBeUndefined();
		// 判据二：它仍是一条**被记录**的回收失败（原因文本）。
		expect(diags).toHaveLength(1);
		expect(diags[0]?.detail).toContain("close threw boom");
		expect(counts).toEqual([1]);
		// 判据三：第二次（幂等）不重复上报。
		await expect(store.disposeAll()).resolves.toBeUndefined();
		expect(diags).toHaveLength(1);
	});

	it("真 createPool() 超 closeGraceMs ⇒ 诊断含「超时 + destroy」（默认工厂的 onEvent 真的接出去了）", async () => {
		const sb = sandbox("w4-diag-grace-");
		const wire = await hangingWire();
		CLOSERS.push(() => wire.close());
		writeConfig(sb.configPath, { work: { server: wire.base, vaultKey: "onedev:work" } }, "work");
		const diags: SessionDiagnostic[] = [];
		// 不注入 transport：走 store 的**生产默认工厂**（createPool + env + poolOptions）。
		const store = new SessionStore({
			env: {},
			fetcher: countingVault(),
			poolOptions: { closeGraceMs: 25 },
			onDiagnostic: (diag) => diags.push(diag),
		});
		STORES.push(store);
		const admission = await store.admit(descriptor(sb, wire.base));
		// 取消信号只用于收尾（见下方注释）：这里要的是「请求在飞、响应头永不到」。
		const ac = new AbortController();
		const inflight = admission.client
			.request("GET", "/hang", { signal: ac.signal })
			.catch((err: unknown) => err);
		await waitFor(() => wire.hits() === 1);

		// 在途请求挂住 agent.close() ⇒ 25ms 宽限到点 ⇒ destroy + 诊断。
		await store.disposeAll();

		expect(diags).toHaveLength(1);
		expect(diags[0]?.kind).toBe("pool-close-error");
		expect(diags[0]?.generation).toBe(1);
		expect(diags[0]?.detail).toContain("exceeded 25ms");
		expect(diags[0]?.detail).toContain("destroyed");

		// 🔴 收尾不依赖 destroy 的副作用：undici 在 destroy 后对被遗弃的 pending fetch 是否
		// reject 取决于 socket 状态（实测不稳定）。这里显式取消，把"在途请求被遗弃"变成
		// 一次确定的 CANCELLED，而不是让用例靠运气等它自己结束。
		ac.abort();
		const settled = await Promise.race([
			inflight,
			new Promise((r) => setTimeout(() => r("pending"), 300)),
		]);
		expect(settled).not.toBe("pending");
	});
});
