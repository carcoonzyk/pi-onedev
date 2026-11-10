import { spawn } from "node:child_process";
/**
 * JIT / 单实例 / 陈旧 socket / 崩溃重连（pi-onedev#173；决议 #166 §1/§3）。
 *
 * 全部用**真实子进程**：daemon 是 `node dist/daemon/main.js`，竞态用例的客户端也是真实进程。
 * 判据是 socket 的 inode/mode、锁文件内容、上游收到的请求——不是 mock 的调用次数。
 */
import { lstatSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { readLockOwner } from "../src/daemon/lock.js";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import {
	DAEMON_ENTRY,
	type Sandbox,
	cleanupSandbox,
	collectChildJson,
	daemonLogEvents,
	daemonPid,
	ensureDaemonChild,
	ensureDaemonInProcess,
	makeSandbox,
	pidAlive,
	socketExists,
	socketIno,
	staleSocketFile,
	startFakeOneDev,
	waitFor,
	waitForExit,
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

describe("JIT 单实例：跨进程启动竞态（#166 §1）", () => {
	it(
		"3 个进程同时 ensureDaemon ⇒ 只 spawn 1 个 daemon，三者拿到同一个 instanceId",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-jit-race-");
			boxes.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { ok: true } }));
			writeConfig(
				sb.configPath,
				{ work: { server: fake.base, token: "tok-race-0000000000" } },
				"work"
			);

			const children = [ensureDaemonChild(sb), ensureDaemonChild(sb), ensureDaemonChild(sb)];
			const results = await Promise.all(children.map((child) => collectChildJson(child)));
			for (const r of results) expect(r.ok).toBe(true);

			const ids = new Set(results.map((r) => String(r.instanceId)));
			expect(ids.size).toBe(1);
			// 启动门 + 所有权锁的联合效果：只有一个进程真的 spawn。
			expect(results.filter((r) => r.spawned === true)).toHaveLength(1);
			// socket owner / 锁 owner 唯一（instanceId 与 mode 双重判据）。
			const owner = readLockOwner(sb.lockPath);
			expect(owner?.instanceId).toBe([...ids][0]);
			expect(owner === null ? false : pidAlive(owner.pid)).toBe(true);
			expect(lstatSync(sb.socketPath).mode & 0o777).toBe(0o600);

			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			try {
				expect((await cli.runtimeStatus()).instanceId).toBe([...ids][0]);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});

describe("陈旧 socket：只有持锁 daemon 可以回收（#166 §1/§3）", () => {
	it(
		"预置指向死进程的 socket ⇒ 持锁 daemon 回收并重建（replacedStale 事实）",
		{ timeout: 30_000 },
		async () => {
			const sb = makeSandbox("w3-jit-stale-");
			boxes.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(
				sb.configPath,
				{ work: { server: fake.base, token: "tok-stale-000000000" } },
				"work"
			);
			await staleSocketFile(sb.socketPath);
			const staleIno = socketIno(sb);

			const started = await ensureDaemonInProcess(sb);
			expect(started.spawned).toBe(true);
			// 🔴 判据换**强**（pi-onedev#176 施工期实测的 flake，不是本票引入）：
			// 旧断言是"新 inode 号 ≠ 旧 inode 号"，但内核在 unlink 后**复用刚释放的 inode 号**
			// （实测约 1/5 概率假红）。号码不同可以是巧合；真正的不变量是"持锁 daemon 自己
			// 记录了它回收了陈旧 socket"（replacedStale=true）+ 当前路径确实是 socket。
			// 这条比号码比较更强：它判的是 daemon 的动作事实，而不是文件系统的分配序号。
			const startedEvent = daemonLogEvents(sb).find((e) => e.event === "daemon-started");
			expect(
				startedEvent?.replacedStale,
				`持锁 daemon 必须记录 replacedStale=true（实际事件：${JSON.stringify(startedEvent)}）`
			).toBe(true);
			expect(staleIno).not.toBeNull();
			expect(socketIno(sb)).not.toBeNull();
			expect(lstatSync(sb.socketPath).isSocket()).toBe(true);

			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			try {
				expect((await cli.get("/issues")).id).toBeDefined();
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);

	it(
		"未获锁的实例不得 bind / 删除 / 改写 socket（exit 17 且 inode 与 owner 不变）",
		{ timeout: 30_000 },
		async () => {
			const sb = makeSandbox("w3-jit-second-");
			boxes.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(
				sb.configPath,
				{ work: { server: fake.base, token: "tok-second-00000000" } },
				"work"
			);
			const first = await ensureDaemonInProcess(sb);
			const inoBefore = socketIno(sb);
			const ownerBefore = readLockOwner(sb.lockPath);

			const second = spawn(process.execPath, [DAEMON_ENTRY, "--socket", sb.socketPath], {
				stdio: "ignore",
				env: { ...process.env, NODE_OPTIONS: "" },
			});
			expect(await waitForExit(second)).toBe(17);
			expect(socketIno(sb)).toBe(inoBefore);
			expect(readLockOwner(sb.lockPath)?.instanceId).toBe(ownerBefore?.instanceId);

			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			try {
				expect((await cli.runtimeStatus()).instanceId).toBe(first.instanceId);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});

describe("崩溃与重连：pending 全部 DAEMON_DISCONNECTED，写请求不重放（#166 §3）", () => {
	it(
		"kill -9 daemon ⇒ 在途写请求报 DAEMON_DISCONNECTED 且零重放；新请求触发一次新 JIT",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-jit-crash-");
			boxes.push(sb);
			const fake = await startFakeOneDev((req) =>
				req.method === "POST"
					? { status: 200, body: { id: 1 }, delayMs: 4000 }
					: { status: 200, body: { id: 7 } }
			);
			writeConfig(
				sb.configPath,
				{ work: { server: fake.base, token: "tok-crash-0000000000" } },
				"work"
			);
			const first = await ensureDaemonInProcess(sb);
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			const pending = cli.post("/issues", { title: "crash-probe" });
			await waitFor(() => fake.requests.length === 1, 8000, "upstream saw the POST");
			const pid = daemonPid(sb);
			expect(pid).not.toBeNull();
			process.kill(pid as number, "SIGKILL");

			await expect(pending).rejects.toMatchObject({ cause: { code: "DAEMON_DISCONNECTED" } });
			// 写请求绝不自动重放：等足够久，上游仍然只见过那一次 POST。
			await new Promise((r) => setTimeout(r, 300));
			expect(fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
			cli.close();
			expect(socketExists(sb)).toBe(true); // 崩溃留下的陈旧 socket

			const again = await ensureDaemonInProcess(sb);
			expect(again.spawned).toBe(true);
			expect(again.instanceId).not.toBe(first.instanceId);
			const cli2 = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			try {
				await expect(cli2.post("/issues", { title: "after-crash" })).resolves.toMatchObject({
					id: 1,
				});
			} finally {
				cli2.close();
			}
			const posts = fake.requests.filter((r) => r.method === "POST");
			expect(posts).toHaveLength(2);
			expect(posts[1]?.body).toContain("after-crash");
			await fake.close();
		}
	);
});
