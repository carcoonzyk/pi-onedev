/**
 * W3 daemon 测试夹具（pi-onedev#173）。
 *
 * 三条纪律：
 *  - 一切临时物（socket / lock / state / config / 日志）落在 /mnt/tmp 下的 mkdtemp，不进仓库、不进 /tmp；
 *  - **真实 spawn `node dist/...`**：daemon 是 detached 子进程，客户端是真实子进程（竞态用例）；
 *  - 断言打在**真实事实**上（lstat 的 mode/ino、锁文件内容、上游收到的 Authorization、进程存活）。
 */
import { type ChildProcess, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import type { EnsureDaemonResult } from "../../src/daemon/ensure.js";
import { readLockOwner } from "../../src/daemon/lock.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
export const DAEMON_ENTRY = path.join(REPO_ROOT, "dist", "daemon", "main.js");

export interface Sandbox {
	dir: string;
	runtimeDir: string;
	socketPath: string;
	lockPath: string;
	statePath: string;
	configPath: string;
	logPath: string;
}

let seq = 0;

export function makeSandbox(prefix: string): Sandbox {
	const dir = mkdtempSync(path.join("/mnt/tmp", prefix));
	const paths = resolveDaemonPaths({ runtimeDir: dir, env: {} });
	seq += 1;
	return {
		dir,
		runtimeDir: dir,
		socketPath: paths.socketPath,
		lockPath: paths.lockPath,
		statePath: paths.statePath,
		configPath: path.join(dir, "config.json"),
		logPath: path.join(dir, `daemon-${String(seq)}.jsonl`),
	};
}

export interface ConfigAccount {
	server: string;
	token?: string;
	vaultKey?: string;
}

/** 写 0600 的配置文件（真实形状：loadConfig 会检查权限）。 */
export function writeConfig(
	configPath: string,
	accounts: Record<string, ConfigAccount>,
	defaultAccount?: string
): { size: number; mtimeMs: number } {
	const payload = { ...(defaultAccount === undefined ? {} : { defaultAccount }), accounts };
	const text = JSON.stringify(payload);
	writeFileSync(configPath, text, { mode: 0o600 });
	chmodSync(configPath, 0o600);
	const st = lstatSync(configPath);
	return { size: st.size, mtimeMs: st.mtimeMs };
}

interface RecordedRequest {
	method: string;
	path: string;
	authorization: string;
	body: string;
	at: number;
	/**
	 * 上游在**写完响应头之前**就观测到连接关闭（pi-onedev#175 取消判据）。
	 *
	 * 只有真正的 socket 中止才会命中：客户端本地 reject、daemon 本地 reject 都不会。
	 * 正常收尾（`res.end()` 之后 close）恒为 false。
	 */
	closedEarly: boolean;
}

export type FakeHandler = (
	req: RecordedRequest
) =>
	| { status: number; body: unknown; delayMs?: number }
	| Promise<{ status: number; body: unknown }>;

export interface FakeOneDev {
	base: string;
	requests: RecordedRequest[];
	close(): Promise<void>;
}

export async function startFakeOneDev(handler: FakeHandler): Promise<FakeOneDev> {
	const requests: RecordedRequest[] = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk: Buffer) => {
			body += chunk.toString("utf8");
		});
		req.on("end", () => {
			const recorded: RecordedRequest = {
				method: req.method ?? "GET",
				path: new URL(req.url ?? "/", "http://fake").pathname,
				authorization: String(req.headers.authorization ?? ""),
				body,
				at: Date.now(),
				closedEarly: false,
			};
			requests.push(recorded);
			res.on("close", () => {
				if (!res.writableEnded) recorded.closedEarly = true;
			});
			void Promise.resolve(handler(recorded))
				.then((out) => {
					const send = () => {
						// 已被取消的上游连接不能再写（否则 writeHead 会在已销毁的 socket 上抛错）。
						if (res.writableEnded || res.destroyed) return;
						res.writeHead(out.status, { "content-type": "application/json" });
						res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
					};
					if ("delayMs" in out && typeof out.delayMs === "number") setTimeout(send, out.delayMs);
					else send();
				})
				.catch(() => {
					res.writeHead(500, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "handler failed" }));
				});
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		base: `http://127.0.0.1:${String(port)}`,
		requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

/**
 * 假 pi-vault-rust：按调用顺序吐出 `secrets[i]`（用尽后吐最后一个，避免"越界即崩"混淆判据）。
 * counter 文件记录**真实调用次数**——"刷新了几次 / 换代取了几次密钥"的唯一硬证据。
 *
 * `delayMs` 让凭证解析**慢下来**：并发接入用例需要两次准入真的在窗口里重叠，靠 setTimeout
 * 之外的猜测（比如希望调度恰好交错）都不算判据。
 */
export function fakeVault(
	sandbox: Sandbox,
	secrets: string[],
	opts: { delayMs?: number } = {}
): { bin: string; calls: () => number } {
	const counterPath = path.join(
		sandbox.dir,
		`vault-calls-${String(Math.random()).slice(2, 8)}.txt`
	);
	writeFileSync(counterPath, "0", { mode: 0o600 });
	const bin = path.join(sandbox.dir, `fake-vault-${String(Math.random()).slice(2, 8)}.mjs`);
	const script = [
		"#!/usr/bin/env node",
		'import { readFileSync, writeFileSync } from "node:fs";',
		`const counter = ${JSON.stringify(counterPath)};`,
		`const secrets = ${JSON.stringify(secrets)};`,
		`const delayMs = ${String(opts.delayMs ?? 0)};`,
		"const n = Number(readFileSync(counter, 'utf8')) || 0;",
		"writeFileSync(counter, String(n + 1));",
		"const emit = () => process.stdout.write(secrets[Math.min(n, secrets.length - 1)] + '\\n');",
		"if (delayMs > 0) setTimeout(emit, delayMs); else emit();",
	].join("\n");
	writeFileSync(bin, script, { mode: 0o755 });
	chmodSync(bin, 0o755);
	return { bin, calls: () => Number(readFileSync(counterPath, "utf8")) };
}

/** 假 vault：直接以 locked 失败（stderr 是真实形态之一）。 */
export function lockedVault(sandbox: Sandbox): string {
	const bin = path.join(sandbox.dir, `fake-vault-locked-${String(Math.random()).slice(2, 8)}.mjs`);
	writeFileSync(
		bin,
		[
			"#!/usr/bin/env node",
			'process.stderr.write("pi-vault-rust: vault is locked\\n");',
			"process.exit(1);",
		].join("\n"),
		{ mode: 0o755 }
	);
	chmodSync(bin, 0o755);
	return bin;
}

/** Basic 头里的 token（上游视角：换没换代，只看这一个字段）。 */
export function basicToken(authorization: string): string {
	const encoded = authorization.replace(/^Basic\s+/i, "");
	return Buffer.from(encoded, "base64").toString("utf8").split(":")[1] ?? "";
}

function daemonEnvFor(
	sandbox: Sandbox,
	extra: Record<string, string> = {}
): Record<string, string> {
	return { PI_ONEDEV_DAEMON_LOG: sandbox.logPath, ...extra };
}

/**
 * 读 daemon 的 JSONL 诊断日志（事件面证据）。
 *
 * 为什么要一个公共入口：daemon 是 detached + stdio:"ignore" 的，它自己的动作事实
 * （replacedStale / drained / socketRemoved…）只写在这份日志里；多处各写一份解析就会
 * 各错一版。缺失/损坏 ⇒ 空数组（调用方据此判红，而不是抛错）。
 */
export function daemonLogEvents(sandbox: Sandbox): Array<Record<string, unknown>> {
	try {
		return readFileSync(sandbox.logPath, "utf8")
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	} catch {
		return [];
	}
}

export function readStateFile(sandbox: Sandbox): Record<string, unknown> | null {
	try {
		return JSON.parse(readFileSync(sandbox.statePath, "utf8")) as Record<string, unknown>;
	} catch {
		return null;
	}
}

export function daemonPid(sandbox: Sandbox): number | null {
	return readLockOwner(sandbox.lockPath)?.pid ?? null;
}

export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export async function waitFor(
	predicate: () => boolean,
	timeoutMs = 8000,
	label = "condition"
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`waitFor timeout: ${label}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

export async function waitForExit(child: ChildProcess, timeoutMs = 8000): Promise<number | null> {
	if (child.exitCode !== null) return child.exitCode;
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("waitForExit timeout")), timeoutMs);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
	return child.exitCode;
}

/** 在某进程内调用 ensureDaemon（真实 dist 入口解析）。 */
export async function ensureDaemonInProcess(
	sandbox: Sandbox,
	opts: {
		timeoutMs?: number;
		idleMs?: number;
		replaceIncompatible?: boolean;
		extraEnv?: Record<string, string>;
	} = {}
): Promise<EnsureDaemonResult & { spawned: boolean }> {
	const { ensureDaemon } = await import("../../src/daemon/ensure.js");
	return ensureDaemon({
		socketPath: sandbox.socketPath,
		timeoutMs: opts.timeoutMs ?? 20_000,
		...(opts.replaceIncompatible === undefined
			? {}
			: { replaceIncompatible: opts.replaceIncompatible }),
		daemonEnv: daemonEnvFor(
			sandbox,
			opts.idleMs === undefined
				? (opts.extraEnv ?? {})
				: { PI_ONEDEV_IDLE_MS: String(opts.idleMs), ...(opts.extraEnv ?? {}) }
		),
	});
}

/** 真实子进程调用 ensureDaemon（启动竞态用例必须跨进程）。 */
export function ensureDaemonChild(
	sandbox: Sandbox,
	opts: { idleMs?: number; timeoutMs?: number } = {}
): ChildProcess {
	const script = [
		`import { ensureDaemon } from ${JSON.stringify(path.join(REPO_ROOT, "dist", "daemon", "ensure.js"))};`,
		"const socketPath = process.argv[1];",
		"const daemonEnv = JSON.parse(process.argv[2]);",
		"try {",
		"  const r = await ensureDaemon({ socketPath, daemonEnv, timeoutMs: 20000 });",
		"  console.log(JSON.stringify({ ok: true, ...r }));",
		"} catch (err) {",
		"  console.log(JSON.stringify({ ok: false, code: err?.cause?.code ?? null, message: String(err?.message ?? err) }));",
		"}",
	].join("\n");
	return spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			script,
			sandbox.socketPath,
			JSON.stringify(
				daemonEnvFor(
					sandbox,
					opts.idleMs === undefined ? {} : { PI_ONEDEV_IDLE_MS: String(opts.idleMs) }
				)
			),
		],
		{ stdio: ["ignore", "pipe", "pipe"] }
	);
}

export async function collectChildJson(child: ChildProcess): Promise<Record<string, unknown>> {
	let out = "";
	let err = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		out += chunk.toString("utf8");
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		err += chunk.toString("utf8");
	});
	await waitForExit(child, 40_000);
	const line = out
		.trim()
		.split("\n")
		.filter((l) => l.length > 0)
		.pop();
	if (line === undefined)
		throw new Error(
			`child produced no JSON (exit=${String(child.exitCode)}): ${err.slice(0, 400)}`
		);
	return JSON.parse(line) as Record<string, unknown>;
}

/** 建一个"真实存在过、进程已被 SIGKILL"的陈旧 socket 文件。 */
export async function staleSocketFile(socketPath: string): Promise<void> {
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import net from "node:net"; net.createServer().listen(process.argv[1], () => process.stdout.write("ready\\n"));`,
			socketPath,
		],
		{ stdio: ["ignore", "pipe", "pipe"] }
	);
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("stale socket child never became ready")),
			5000
		);
		child.stdout?.on("data", (chunk: Buffer) => {
			if (chunk.toString().includes("ready")) {
				clearTimeout(timer);
				resolve();
			}
		});
		child.once("error", reject);
	});
	child.kill("SIGKILL");
	await new Promise<void>((resolve) => child.once("exit", () => resolve()));
	if (!lstatSync(socketPath).isSocket())
		throw new Error("child did not leave a socket file behind");
}

/** 把配置文件改内容但保持**同尺寸同 mtime**（证明换代不靠 mtime/尺寸）。 */
export function rewriteConfigSameStat(configPath: string, text: string): void {
	const before = lstatSync(configPath);
	writeFileSync(configPath, text, { mode: 0o600 });
	chmodSync(configPath, 0o600);
	const after = lstatSync(configPath);
	if (after.size !== before.size)
		throw new Error(
			`rewriteConfigSameStat: size changed (${String(before.size)} → ${String(after.size)})`
		);
	utimesSync(configPath, before.atime, before.mtime);
}

export function cleanupSandbox(sandbox: Sandbox): void {
	const pid = daemonPid(sandbox);
	if (pid !== null && pidAlive(pid)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// 已退出：无副作用。
		}
	}
	rmSync(sandbox.dir, { recursive: true, force: true });
}

export function socketExists(sandbox: Sandbox): boolean {
	return existsSync(sandbox.socketPath);
}

export function socketIno(sandbox: Sandbox): number | null {
	try {
		return lstatSync(sandbox.socketPath).ino;
	} catch {
		return null;
	}
}
