/**
 * JIT 启动器的**去重键**与**启动门清理**（pi-onedev#173 轮 2 / W-2）。
 *
 * 两条病史（review W-2）：
 *  ① inflight 键只有 `socketPath|replaceIncompatible`：两个调用方要**不同的 daemonEnv**
 *     （PI_ONEDEV_IDLE_MS / PI_VAULT_BIN / PI_ONEDEV_TOKEN…）却共用一个 promise ⇒ 后者的
 *     环境被前者静默决定。键必须包含它真正会影响的东西。
 *  ② 入口解析抛错时启动门（O_EXCL 的 daemon.spawn）没被清掉：之后 timeoutMs 内所有调用都
 *     得到误导性的「another spawner held the gate」——启动门是**一次性信号**，不是锁。
 *
 * 判据是**spawn 次数**与**门文件是否还在盘上**，不是错误文案的转述。
 */
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type EnsureDaemonOptions, ensureDaemon } from "../src/daemon/ensure.js";
import { OneDevError } from "../src/runtime/error.js";
import { configInvalidCause } from "../src/runtime/failure.js";

const SANDBOX = mkdtempSync("/mnt/tmp/w3-ensure-");
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }));

let seq = 0;
function freshSocket(): { socketPath: string; runtimeDir: string; gatePath: string } {
	seq += 1;
	const runtimeDir = path.join(SANDBOX, `case${String(seq)}`);
	const socketPath = path.join(runtimeDir, "daemon.sock");
	return { socketPath, runtimeDir, gatePath: path.join(runtimeDir, "daemon.spawn") };
}

/** 永远"没起来"的探针：让 ensure 走到 spawn + 有界超时那条路。 */
const absentProbe: EnsureDaemonOptions["probeFn"] = async () => ({
	status: "absent",
	detail: "test-probe",
});

/** 假子进程：只需要 unref + exitCode（ensure 只看 exitCode 写诊断）。 */
function fakeChild(): ChildProcess {
	return { unref: () => {}, exitCode: null } as unknown as ChildProcess;
}

function countingSpawn(): {
	spawnFn: NonNullable<EnsureDaemonOptions["spawnFn"]>;
	calls: () => number;
} {
	let calls = 0;
	const spawnFn = (() => {
		calls += 1;
		return fakeChild();
	}) as unknown as NonNullable<EnsureDaemonOptions["spawnFn"]>;
	return { spawnFn, calls: () => calls };
}

describe("ensureDaemon 的进程内 single-flight 键（#166 §1 / 轮 2 W-2）", () => {
	it("相同选项的并发 ensure ⇒ 只 spawn 一次（single-flight 仍有效）", async () => {
		const { socketPath, runtimeDir } = freshSocket();
		const { spawnFn, calls } = countingSpawn();
		const opts = {
			socketPath,
			runtimeDir,
			daemonEnv: { PI_ONEDEV_IDLE_MS: "1000" },
			timeoutMs: 120,
			pollIntervalMs: 5,
			spawnFn,
			probeFn: absentProbe,
		};
		const results = await Promise.allSettled([
			ensureDaemon(opts),
			ensureDaemon({ ...opts }),
			ensureDaemon({ ...opts }),
		]);
		expect(results.every((r) => r.status === "rejected")).toBe(true);
		expect(calls()).toBe(1);
		// 共用同一个 promise 的判据是**同一个 rejection 实例**（不是"两次都失败了"）。
		const reasons = results.map((r) => (r.status === "rejected" ? r.reason : null));
		expect(reasons[1]).toBe(reasons[0]);
		expect(reasons[2]).toBe(reasons[0]);
	});

	it("daemonEnv 不同 ⇒ 不得共用同一个 promise（各自真正想 spawn 的 daemon 不同）", async () => {
		const { socketPath, runtimeDir } = freshSocket();
		const { spawnFn, calls } = countingSpawn();
		const base = {
			socketPath,
			runtimeDir,
			timeoutMs: 120,
			pollIntervalMs: 5,
			spawnFn,
			probeFn: absentProbe,
		};
		const results = await Promise.allSettled([
			ensureDaemon({ ...base, daemonEnv: { PI_ONEDEV_IDLE_MS: "1000" } }),
			ensureDaemon({ ...base, daemonEnv: { PI_ONEDEV_IDLE_MS: "999999" } }),
		]);
		expect(results.every((r) => r.status === "rejected")).toBe(true);
		// 两个 promise 必须是**各自的一次运行**：错误实例不同（旧实现会返回同一个 promise）。
		// 跨进程启动门仍然只允许一个真 spawn（这正是门的职责，不是去重键的职责）。
		const [first, second] = results.map((r) => (r.status === "rejected" ? r.reason : null));
		expect(first).not.toBe(second);
		expect(calls()).toBe(1);
	});

	it("opts.env **内容相同**（两个独立对象）⇒ 仍必须共用同一个 promise 且只 spawn 一次", async () => {
		const { socketPath, runtimeDir } = freshSocket();
		const { spawnFn, calls } = countingSpawn();
		const base = {
			socketPath,
			runtimeDir,
			timeoutMs: 120,
			pollIntervalMs: 5,
			spawnFn,
			probeFn: absentProbe,
		};
		// 🔴 轮 4 / P2-2：上一轮只证了"不同 ⇒ 不共用"，没证"相同 ⇒ 仍共用"。
		// 若去重键退化成"每次唯一的随机值"（彻底废掉 single-flight JIT），旧用例仍全绿——
		// 因为它的判据只是"两个 rejection 不是同一个实例"。判据必须是**反方向**：
		// 内容相同的两个 env 对象得到同一个 promise，且真的只 spawn 一次。
		const results = await Promise.allSettled([
			ensureDaemon({ ...base, env: { PI_ONEDEV_TOKEN: "same-env-token" } }),
			ensureDaemon({ ...base, env: { PI_ONEDEV_TOKEN: "same-env-token" } }),
		]);
		expect(results.every((r) => r.status === "rejected")).toBe(true);
		const [first, second] = results.map((r) => (r.status === "rejected" ? r.reason : null));
		expect(first).toBe(second);
		expect(calls()).toBe(1);
	});

	it("opts.env 不同（同 socket、不同 PI_ONEDEV_TOKEN）⇒ 也不得共用同一个 promise", async () => {
		const { socketPath, runtimeDir } = freshSocket();
		const { spawnFn, calls } = countingSpawn();
		const base = {
			socketPath,
			runtimeDir,
			timeoutMs: 120,
			pollIntervalMs: 5,
			spawnFn,
			probeFn: absentProbe,
		};
		// 🔴 轮 2 的 P2-2：去重键只含 daemonEnv/entryPath/socketPath，**不含 opts.env**。
		// 两个调用方用 env 传不同凭证（同 XDG、同 socket）时仍共用一个 promise ⇒ 后者的
		// 环境被前者静默决定（W-2 的原形态从另一个入口复现）。
		const results = await Promise.allSettled([
			ensureDaemon({ ...base, env: { PI_ONEDEV_TOKEN: "env-token-a" } }),
			ensureDaemon({ ...base, env: { PI_ONEDEV_TOKEN: "env-token-b" } }),
		]);
		expect(results.every((r) => r.status === "rejected")).toBe(true);
		const [first, second] = results.map((r) => (r.status === "rejected" ? r.reason : null));
		expect(first).not.toBe(second);
		// 反方向的判据在同文件上一条用例里（相同内容 ⇒ 同一个 promise）。两条合起来才证明
		// 键是按**内容**判定的，而不是恒等/恒不等。
		expect(calls()).toBe(1);
	});
});

describe("启动门（daemon.spawn）是一次性信号，不是锁（轮 2 W-2）", () => {
	it("入口解析抛错 ⇒ 门被清掉；后续调用不得被误导成「another spawner held the gate」", async () => {
		const { socketPath, runtimeDir, gatePath } = freshSocket();
		const spawn = countingSpawn();
		const resolveEntry = (): string => {
			throw new OneDevError("pi-onedev: resolved daemon entry is missing", undefined, false, {
				cause: configInvalidCause("entry missing"),
			});
		};
		await expect(
			ensureDaemon({
				socketPath,
				runtimeDir,
				timeoutMs: 120,
				pollIntervalMs: 5,
				spawnFn: spawn.spawnFn,
				probeFn: absentProbe,
				resolveEntry,
			})
		).rejects.toMatchObject({ cause: { code: "CONFIG_INVALID" } });
		// 门是"我拿到了，我负责清掉"：入口解析失败也必须清（否则下一个 spawner 被挡）。
		expect(existsSync(gatePath)).toBe(false);
		expect(spawn.calls()).toBe(0);

		// 同一个目录再调一次（这次入口有效）：报的必须是"没就绪"，不是"门被别人占着"。
		const second = await ensureDaemon({
			socketPath,
			runtimeDir,
			entryPath: path.join(SANDBOX, "nonexistent-main.js"),
			timeoutMs: 120,
			pollIntervalMs: 5,
			spawnFn: spawn.spawnFn,
			probeFn: absentProbe,
		}).catch((err: unknown) => err as Error);
		expect(second).toBeInstanceOf(Error);
		expect(String((second as Error).message)).not.toMatch(/another spawner/);
		expect(spawn.calls()).toBe(1);
		expect(existsSync(gatePath)).toBe(false);
	});
});
