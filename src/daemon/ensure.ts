import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
/**
 * JIT daemon 启动（pi-onedev#173；决议 #166 §1/§2）。
 *
 * 三层去重 + 两个判据：
 *   1. **进程内 single-flight**：同一个 socket scope 的并发 `ensureDaemon()` 共用一个 promise。
 *   2. **跨进程启动门**（`daemon.spawn`，O_EXCL）：只有拿到门的进程去 spawn；其余等 ready。
 *      daemon 自己还会再用所有权锁仲裁一次——门只是"少起进程"，锁才是"唯一 daemon"。
 *   3. **就绪判据 = hello**（不是"能 connect"）：陈旧 socket 也能 connect，只有 ack 能证明
 *      "有一个说完协议的 daemon"。
 *
 * 失败纪律：major 不兼容 ⇒ DAEMON_INCOMPATIBLE + 可执行指引（不静默降级、不回退 Direct）；
 * 权限/owner 异常 ⇒ DAEMON_SOCKET_INSECURE（不 unlink、不另起）；有界超时 ⇒ 结构化失败，
 * 绝不无限重启。替换不兼容 daemon 的唯一自动路径要求**证明空闲**（状态旁文件 + pid 存活）。
 */
import { closeSync, lstatSync, openSync, statSync, unlinkSync } from "node:fs";
import * as path from "node:path";
import { disconnectedError } from "../protocol/errors.js";
import { PROTOCOL_MAJOR } from "../protocol/limits.js";
import type { HelloAck } from "../protocol/messages.js";
import { resolveDaemonEntry } from "./entry.js";
import { errnoCode, insecureError } from "./fs-errors.js";
import { readLockOwner } from "./lock.js";
import { type DaemonPaths, ensureRuntimeDir, resolveDaemonPaths } from "./paths.js";
import {
	type PeerDescription,
	type ProbeOutcome,
	incompatibleError,
	probeDaemon,
	readDaemonState,
} from "./probe.js";

export interface EnsureDaemonOptions {
	socketPath?: string;
	runtimeDir?: string;
	env?: NodeJS.ProcessEnv;
	entryPath?: string;
	/** 显式传给 daemon 进程的环境（默认继承；`PI_ONEDEV_*_ENV` 由本函数补上）。 */
	daemonEnv?: Record<string, string>;
	timeoutMs?: number;
	pollIntervalMs?: number;
	gateStaleMs?: number;
	/** 仅在**证明空闲**时替换不兼容的 daemon（默认 false = 只报错）。 */
	replaceIncompatible?: boolean;
	spawnFn?: typeof nodeSpawn;
	/** 入口解析（默认 resolveDaemonEntry；测试可注入以驱动"解析抛错"路径）。 */
	resolveEntry?: (moduleUrl: string) => string;
	probeFn?: (socketPath: string, timeoutMs: number) => Promise<ProbeOutcome>;
	sleepFn?: (ms: number) => Promise<void>;
	killedFn?: (pid: number, signal: NodeJS.Signals) => void;
}

export interface EnsureDaemonResult {
	socketPath: string;
	instanceId: string;
	serverVersion: string;
	protocolMajor: number;
	protocolMinor: number;
	/** true = 本进程真的 spawn 了 daemon（启动门的持有者）。 */
	spawned: boolean;
}

const inflight = new Map<string, Promise<EnsureDaemonResult>>();

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function toResult(ack: HelloAck, socketPath: string, spawned: boolean): EnsureDaemonResult {
	return {
		socketPath,
		instanceId: ack.instanceId,
		serverVersion: ack.serverVersion,
		protocolMajor: ack.protocolMajor,
		protocolMinor: ack.protocolMinor,
		spawned,
	};
}

function peerOf(
	outcome: Extract<ProbeOutcome, { status: "incompatible" }>,
	paths: DaemonPaths
): PeerDescription {
	if (outcome.ack !== null)
		return { instanceId: outcome.ack.instanceId, protocolMajor: outcome.ack.protocolMajor };
	const state = readDaemonState(paths.statePath);
	return {
		instanceId: state?.instanceId ?? "",
		protocolMajor: state?.protocolMajor ?? -1,
	};
}

/**
 * 进程内 single-flight 的键：**所有**决定"要起哪个 daemon"的输入都必须进键。
 *
 * 🔴 病史（轮 2 / W-2）：键只有 `socketPath|replaceIncompatible` 时，两个调用方要不同的
 * `daemonEnv`（PI_ONEDEV_IDLE_MS / PI_VAULT_BIN / PI_ONEDEV_TOKEN…）或不同入口，却共用一个
 * promise ⇒ 后者的环境被前者静默决定。这是"去重"变成"串味"的经典形态。
 * 键里的 daemonEnv 按键名排序，避免同一组环境因书写顺序不同被当成两次启动。
 *
 * 🔴 第二个漏掉的通道（轮 3 / P2-2）：`opts.env`。它既是本进程解析路径用的环境，也是
 * **daemon 子进程继承的整套环境**（spawnDaemon 里 `opts.env ?? process.env`）——两个调用方用
 * 同 socket、不同 `PI_ONEDEV_TOKEN`/`PI_ONEDEV_IDLE_MS` 时仍共用一个 promise，后者的环境被
 * 前者静默决定。现在整套 env 进键。**取摘要而不是原文**：键会在内存里活到 promise 完成，
 * 不该把 token 原文塞进一个可能被调试器展开的字符串。
 */
function inflightKey(socketPath: string, opts: EnsureDaemonOptions): string {
	const env = opts.daemonEnv;
	const envKey =
		env === undefined
			? null
			: Object.keys(env)
					.sort()
					.map((k) => [k, env[k]] as const);
	return JSON.stringify([
		socketPath,
		opts.replaceIncompatible === true,
		opts.entryPath ?? null,
		envKey ?? null,
		opts.env === undefined ? null : envDigest(opts.env),
	]);
}

/** 整套环境变量的稳定摘要（键排序 ⇒ 同一组环境恒得同一个值）。 */
function envDigest(env: NodeJS.ProcessEnv): string {
	const entries = Object.keys(env)
		.sort()
		.map((key) => [key, env[key] ?? null] as const);
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
}

export async function ensureDaemon(opts: EnsureDaemonOptions = {}): Promise<EnsureDaemonResult> {
	const paths = resolveDaemonPaths({
		...(opts.env === undefined ? {} : { env: opts.env }),
		...(opts.socketPath === undefined ? {} : { socketPath: opts.socketPath }),
		...(opts.runtimeDir === undefined ? {} : { runtimeDir: opts.runtimeDir }),
	});
	const key = inflightKey(paths.socketPath, opts);
	const existing = inflight.get(key);
	if (existing !== undefined) return existing;
	const started = runEnsure(paths, opts);
	const tracked = started.finally(() => {
		inflight.delete(key);
	});
	inflight.set(key, tracked);
	return tracked;
}

async function runEnsure(
	paths: DaemonPaths,
	opts: EnsureDaemonOptions
): Promise<EnsureDaemonResult> {
	const probe = opts.probeFn ?? probeDaemon;
	const nap = opts.sleepFn ?? sleep;
	const timeoutMs = opts.timeoutMs ?? 15_000;
	const pollIntervalMs = opts.pollIntervalMs ?? 25;
	const gateStaleMs = opts.gateStaleMs ?? Math.max(timeoutMs, 5000);

	const first = await probe(paths.socketPath, 1500);
	if (first.status === "ready") return toResult(first.ack, paths.socketPath, false);
	if (first.status === "insecure") throw first.error;
	if (first.status === "incompatible") {
		if (opts.replaceIncompatible !== true) throw incompatibleError(peerOf(first, paths));
		await controlledReload(paths, peerOf(first, paths), opts, nap);
	}

	ensureRuntimeDir(paths.runtimeDir);
	const gatePath = path.join(paths.runtimeDir, "daemon.spawn");
	let gateHeld = false;
	for (let attempt = 0; attempt < 2 && !gateHeld; attempt += 1) {
		try {
			closeSync(openSync(gatePath, "wx", 0o600));
			gateHeld = true;
		} catch (err) {
			if (errnoCode(err) !== "EEXIST")
				throw insecureError(`cannot open daemon spawn gate ${gatePath}: ${(err as Error).message}`);
			// 已有启动者在跑：等它 ready；门若已陈旧（启动者崩溃），清门后重试一次。
			const ready = await waitReady(probe, paths, timeoutMs, pollIntervalMs, nap);
			if (ready !== null) return toResult(ready, paths.socketPath, false);
			const age = Date.now() - safeMtime(gatePath);
			if (age <= gateStaleMs)
				throw spawnTimeout(paths, timeoutMs, `another spawner held the gate for ${String(age)}ms`);
			try {
				unlinkSync(gatePath);
			} catch {
				// 已被启动者自己清掉：重试即可。
			}
		}
	}
	if (!gateHeld) throw spawnTimeout(paths, timeoutMs, "spawn gate stayed busy");

	// 🔴 spawnDaemon 必须在 try 内（轮 2 / W-2）：入口解析抛错时若跳过 finally，启动门会留在
	// 盘上，之后 timeoutMs 内所有调用都得到误导性的「another spawner held the gate」——门是
	// **一次性信号**，谁建的谁清，任何出口都必须清。
	try {
		const child = spawnDaemon(paths, opts);
		const ready = await waitReady(probe, paths, timeoutMs, pollIntervalMs, nap);
		if (ready === null)
			throw spawnTimeout(paths, timeoutMs, `daemon child exit=${String(child.exitCode)}`);
		return toResult(ready, paths.socketPath, true);
	} finally {
		try {
			unlinkSync(gatePath);
		} catch {
			// 已被别人清掉（门是一次性信号，不是锁）。
		}
	}
}

function safeMtime(file: string): number {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return Date.now();
	}
}

function spawnTimeout(paths: DaemonPaths, timeoutMs: number, detail: string) {
	return disconnectedError(
		`daemon did not become ready within ${String(timeoutMs)}ms (${detail}); socket ${paths.socketPath}`
	);
}

function spawnDaemon(paths: DaemonPaths, opts: EnsureDaemonOptions): ChildProcess {
	// 🔴 传**本模块**的 import.meta.url：同源推导的起点必须是"当前已加载扩展"，不是 entry.ts 自己。
	const resolveEntry = opts.resolveEntry ?? resolveDaemonEntry;
	const entry = opts.entryPath ?? resolveEntry(import.meta.url);
	const env: NodeJS.ProcessEnv = {
		...(opts.env ?? process.env),
		...(opts.daemonEnv ?? {}),
		PI_ONEDEV_SOCKET_PATH: paths.socketPath,
		// daemon 是我们的产物：不让宿主的 NODE_OPTIONS（测试/调试注入）改变它的语义。
		NODE_OPTIONS: "",
	};
	const spawnFn = opts.spawnFn ?? nodeSpawn;
	const child = spawnFn(process.execPath, [entry, "--socket", paths.socketPath], {
		detached: true,
		stdio: "ignore",
		env,
	});
	child.unref();
	return child;
}

async function waitReady(
	probe: (socketPath: string, timeoutMs: number) => Promise<ProbeOutcome>,
	paths: DaemonPaths,
	timeoutMs: number,
	pollIntervalMs: number,
	nap: (ms: number) => Promise<void>
): Promise<HelloAck | null> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const outcome = await probe(paths.socketPath, 1000);
		if (outcome.status === "ready") return outcome.ack;
		if (outcome.status === "insecure") throw outcome.error;
		if (outcome.status === "incompatible") throw incompatibleError(peerOf(outcome, paths));
		if (Date.now() >= deadline) return null;
		await nap(pollIntervalMs);
	}
}

/**
 * 受控重载（决议 #166 §2）：**仅当"无活动连接且无进行中请求"**才允许替换不兼容 daemon。
 *
 * 判据全部来自 daemon 自己写的状态旁文件（非秘密）+ 锁 owner 的 pid 存活：
 * 无法证明空闲 ⇒ 拒绝替换（fail-closed，绝不"猜它应该没在忙"）。
 */
async function controlledReload(
	paths: DaemonPaths,
	peer: PeerDescription,
	opts: EnsureDaemonOptions,
	nap: (ms: number) => Promise<void>
): Promise<void> {
	const state = readDaemonState(paths.statePath);
	const kill = opts.killedFn ?? ((pid, signal) => process.kill(pid, signal));
	if (state === null || peer.instanceId.length === 0 || state.instanceId !== peer.instanceId)
		throw incompatibleError(peer, "no verifiable daemon state; refusing to replace");
	if (state.connections > 0 || state.activeRequests > 0)
		throw incompatibleError(
			peer,
			`daemon is busy (connections=${String(state.connections)}, activeRequests=${String(state.activeRequests)}); refusing to replace`
		);
	const owner = readLockOwner(paths.lockPath);
	if (owner === null || owner.pid !== state.pid)
		throw incompatibleError(peer, "daemon state and ownership lock disagree; refusing to replace");
	kill(owner.pid, "SIGTERM");
	const timeoutMs = opts.timeoutMs ?? 15_000;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const still = await (opts.probeFn ?? probeDaemon)(paths.socketPath, 500);
		if (still.status === "absent") return;
		await nap(25);
	}
	try {
		lstatSync(paths.socketPath);
	} catch {
		return;
	}
	throw incompatibleError(peer, "graceful reload did not release the socket in time");
}
