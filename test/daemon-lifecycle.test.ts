/**
 * 闲置退出与信号清理（pi-onedev#173；决议 #166 §4）。
 *
 * 判据是**真实时间上的进程事实**：socket 文件消失、pid 死亡、锁文件仍在且 owner 未变、
 * 继任者能正常起来。IdleLease 的纯语义另有一组状态机断言（不依赖时钟抖动）。
 */
import { lstatSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { IdleLease } from "../src/daemon/lease.js";
import { readLockOwner } from "../src/daemon/lock.js";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import {
	type Sandbox,
	cleanupSandbox,
	ensureDaemonInProcess,
	makeSandbox,
	pidAlive,
	readStateFile,
	socketExists,
	startFakeOneDev,
	waitFor,
	writeConfig,
} from "./support/daemon-harness.js";

const boxes: Sandbox[] = [];
afterEach(() => {
	for (const box of boxes.splice(0)) cleanupSandbox(box);
});

function accountFor(sb: Sandbox, server: string): AccountDescriptor {
	return {
		configPath: sb.configPath,
		selection: { kind: "explicit", accountName: "work" },
		server,
		login: "work",
		credential: { kind: "token" },
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("IdleLease：租约语义（纯状态机）", () => {
	it("只读访问（status）**不**续租：回到空闲后 idleSince 保持原值", () => {
		let now = 0;
		const lease = new IdleLease(1000, () => now);
		now = 400;
		lease.noteConnections(1); // 一次只读访问：连接进来
		now = 500;
		lease.noteConnections(0); // 离开，但没有 noteWork
		expect(lease.snapshot().idleSince).toBe(0);
		now = 1000;
		expect(lease.shouldExit()).toBe(true);
	});

	it("真实工作（me/request）续租：离开后从工作时刻重新计时", () => {
		let now = 0;
		const lease = new IdleLease(1000, () => now);
		now = 400;
		lease.noteConnections(1);
		lease.noteWork();
		now = 500;
		lease.noteConnections(0);
		// 计时起点 = "最后一个客户端离开"（此刻已晚于工作时刻）；工作只负责**允许重置**，
		// 只读访问则保持原起点（上一组用例）。
		expect(lease.snapshot().idleSince).toBe(500);
		now = 1499;
		expect(lease.shouldExit()).toBe(false);
		now = 1500;
		expect(lease.shouldExit()).toBe(true);
	});

	it("有连接或有进行中请求 ⇒ 永不退出", () => {
		let now = 0;
		const lease = new IdleLease(10, () => now);
		now = 10_000;
		lease.noteConnections(1);
		expect(lease.shouldExit()).toBe(false);
		lease.noteConnections(0);
		lease.noteActiveRequests(1);
		expect(lease.shouldExit()).toBe(false);
		lease.noteActiveRequests(0);
		expect(lease.shouldExit()).toBe(true);
	});
});

describe("闲置退出与信号清理（真实进程）", () => {
	it(
		"idle=300ms：无客户端且无进行中请求 ⇒ 退出；锁文件留下、socket 消失",
		{ timeout: 30_000 },
		async () => {
			const sb = makeSandbox("w3-life-idle-");
			boxes.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(
				sb.configPath,
				{ work: { server: fake.base, token: "tok-idle-00000000000" } },
				"work"
			);
			const started = await ensureDaemonInProcess(sb, { idleMs: 300 });
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			await cli.get("/issues");
			cli.close();

			await waitFor(() => !socketExists(sb), 10_000, "socket removed after idle exit");
			const owner = readLockOwner(sb.lockPath);
			expect(owner?.instanceId).toBe(started.instanceId);
			// 进程退出是异步的（socket 先消失、libuv 稍后 reap）：pid 消失要 waitFor，不是立刻断言。
			await waitFor(
				() => (owner === null ? true : !pidAlive(owner.pid)),
				5000,
				"daemon pid reaped"
			);
			expect(lstatSync(sb.lockPath).mode & 0o777).toBe(0o600);
			const state = readStateFile(sb);
			expect(state?.phase).toBe("stopped");
			expect(state?.instanceId).toBe(started.instanceId);
			await fake.close();
		}
	);

	it("有进行中请求时不退出（idle=300ms，上游 1200ms）", { timeout: 30_000 }, async () => {
		const sb = makeSandbox("w3-life-busy-");
		boxes.push(sb);
		const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 5 }, delayMs: 1200 }));
		writeConfig(
			sb.configPath,
			{ work: { server: fake.base, token: "tok-busy-00000000000" } },
			"work"
		);
		const started = await ensureDaemonInProcess(sb, { idleMs: 300 });
		const cli = new UdsOneDevClient({
			socketPath: sb.socketPath,
			account: accountFor(sb, fake.base),
		});
		try {
			const pending = cli.get("/issues");
			await waitFor(() => fake.requests.length === 1, 8000, "upstream saw the request");
			await sleep(700);
			expect(socketExists(sb)).toBe(true);
			const owner = readLockOwner(sb.lockPath);
			expect(owner?.instanceId).toBe(started.instanceId);
			expect(owner === null ? false : pidAlive(owner.pid)).toBe(true);
			await expect(pending).resolves.toMatchObject({ id: 5 });
		} finally {
			cli.close();
		}
		await waitFor(() => !socketExists(sb), 10_000, "socket removed after the request drained");
		await fake.close();
	});

	it("状态查询不续租：只读 status 不得把 idle=1500ms 的寿命拉长", { timeout: 30_000 }, async () => {
		const sb = makeSandbox("w3-life-status-");
		boxes.push(sb);
		const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
		writeConfig(
			sb.configPath,
			{ work: { server: fake.base, token: "tok-status-00000000" } },
			"work"
		);
		const idleMs = 1500;
		await ensureDaemonInProcess(sb, { idleMs });
		// 🔴 计时起点取 **daemon 自己写的 startedAt**（不是测试进程调 ensure 的时刻）：spawn+锁+bind
		// 在高负载下不可忽略，用测试侧时刻会让这条断言在门禁并行时抖动。
		const startedAt = Date.parse(String(readStateFile(sb)?.startedAt));
		expect(Number.isNaN(startedAt)).toBe(false);
		await sleep(Math.max(0, startedAt + 1000 - Date.now()));
		const cli = new UdsOneDevClient({
			socketPath: sb.socketPath,
			account: accountFor(sb, fake.base),
		});
		await cli.runtimeStatus();
		cli.close();
		await waitFor(() => !socketExists(sb), 10_000, "daemon exited after the read-only visit");
		const elapsed = Date.now() - startedAt;
		// 不续租 ⇒ ≈ idle + tick(≤500) = 1500~2000；续租 ⇒ ≈ 1000 + idle = 2500+。
		expect(elapsed).toBeLessThan(idleMs + 900);
		expect(elapsed).toBeGreaterThanOrEqual(idleMs - 200);
		await fake.close();
	});

	it(
		"SIGTERM ⇒ socket 消失、锁文件仍在；继任者正常启动且不被误删",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-life-term-");
			boxes.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(
				sb.configPath,
				{ work: { server: fake.base, token: "tok-term-00000000000" } },
				"work"
			);
			const first = await ensureDaemonInProcess(sb, { idleMs: 60_000 });
			const owner = readLockOwner(sb.lockPath);
			expect(owner).not.toBeNull();
			process.kill((owner as { pid: number }).pid, "SIGTERM");
			await waitFor(() => !socketExists(sb), 10_000, "socket removed on SIGTERM");
			// 🔴 判据是"**socket 先消失、进程随后退出**"，不是"两者在同一瞬间成立"：shutdown
			// 在删 socket 之后还有 writeState("stopped") + store.disposeAll() 两步才 return，
			// 整仓并行跑（8 个 worker）时子进程可能还没被调度到退出——轮 2 门禁实测过一次
			// pidAlive=true（单独跑 3/3 绿）。这里等的是"进程真的死了"，没有放宽判据。
			//
			// 轮 3 / W-2：**单一时限**（删 socket 之后 5s 内退出），不是两个 10s 串行
			// （最坏 20s 且时间轴不可断言）。判据从"最终死没死"升级为"多久才死"。
			const socketGoneAt = Date.now();
			await waitFor(
				() => !pidAlive((owner as { pid: number }).pid),
				5_000,
				"process exited within 5s after socket removal"
			);
			expect(Date.now() - socketGoneAt).toBeLessThan(5_000);
			expect(pidAlive((owner as { pid: number }).pid)).toBe(false);
			// 锁文件**不删**（避免 inode 竞争），owner 记录仍是上一任（诊断用，不是判据）。
			expect(lstatSync(sb.lockPath).isFile()).toBe(true);
			expect(readLockOwner(sb.lockPath)?.instanceId).toBe(first.instanceId);

			const second = await ensureDaemonInProcess(sb, { idleMs: 60_000 });
			expect(second.spawned).toBe(true);
			expect(second.instanceId).not.toBe(first.instanceId);
			expect(readLockOwner(sb.lockPath)?.instanceId).toBe(second.instanceId);
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			try {
				expect((await cli.runtimeStatus()).instanceId).toBe(second.instanceId);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});
