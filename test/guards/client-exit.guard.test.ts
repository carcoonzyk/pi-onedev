/**
 * 守卫：**用完 UDS 客户端之后，进程必须能自己退出**（pi-onedev#180 的墓碑）。
 *
 * ---------------------------------------------------------------------------
 * 病史（真机缺陷，六轮门禁 + A1 终验都没抓到）
 * ---------------------------------------------------------------------------
 * `src/uds/connection.ts` 建链后从未 `unref()`，也从不关闭 ⇒ 客户端 UDS socket 是**活动
 * handle** ⇒ 宿主事件循环不退出。交互式会话看不出来（用户自己退 TUI），但 `pi -p`（脚本/
 * CI）调过一次 onedev 工具后就**永不退出**，只能靠外层 timeout 杀。
 *
 * 为什么已有的 `test/uds-client.test.ts` 抓不到：vitest 里每个用例都会显式 `close()`，
 * 没有任何一条断言"用完客户端之后**进程**能自己退出"。本文件把判据打在**真实子进程的退出码**
 * 上——这是唯一能观测到"handle 吊住事件循环"的形态。
 *
 * ---------------------------------------------------------------------------
 * 判据与负控
 * ---------------------------------------------------------------------------
 *  1. **对照**（证明夹具不吊住进程）：子进程用完客户端后**显式 close()** ⇒ 必须退出；
 *  2. **墓碑**：子进程按生产形态使用（**不调用 close()**，四工具就是这样）⇒ 必须自行退出；
 *  3. **负控**（防"无脑 unref"这种更糟的修法）：请求**在途**时子进程必须仍然存活——
 *     若把 socket 无条件 unref，进程会在响应到达前就退出，请求被静默丢弃。
 *
 * 三条全部打在**真实节点**上：真 daemon（detached 子进程）、真 socket、真上游 HTTP。
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	type Sandbox,
	cleanupSandbox,
	ensureDaemonInProcess,
	makeSandbox,
	startFakeOneDev,
	writeConfig,
} from "../support/daemon-harness.js";
import { tempSocketPath } from "../support/uds-fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLIENT_ENTRY = path.join(REPO_ROOT, "dist", "uds", "client.js");
const SRC_DIR = path.join(REPO_ROOT, "src");

/** 递归取目录下最新的 `.ts` mtime（毫秒）：判 dist 是否过期。 */
function newestSourceMtime(dir: string): number {
	let newest = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(full));
		else if (entry.name.endsWith(".ts")) newest = Math.max(newest, statSync(full).mtimeMs);
	}
	return newest;
}

interface SilentDaemon {
	socketPath: string;
	sockets: Set<net.Socket>;
	close(): Promise<void>;
}

/**
 * 静默 daemon：只 accept、**永不回帧**（对端活着但不说话）。
 * 这是 r1 P1-2 的形态来源：doctor 的 `withTimeout` 到点先返回，客户端那条握手却还挂着。
 */
async function startSilentDaemon(): Promise<SilentDaemon> {
	const tmp = tempSocketPath("pi-onedev-w7-guard-silent-");
	const sockets = new Set<net.Socket>();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		// 读但**不回** hello（必须真读掉字节，否则未读数据会把 FIN 堵在缓冲后面）。
		socket.resume();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.once("listening", () => resolve());
		server.listen(tmp.socketPath);
	});
	return {
		socketPath: tmp.socketPath,
		sockets,
		async close() {
			for (const socket of sockets) socket.destroy();
			sockets.clear();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			tmp.cleanup();
		},
	};
}

/** 慢路径的上游延迟：负控要一个**确定**的在途窗口，不用 sleep 猜时序。 */
const SLOW_MS = 1200;
/**
 * 子进程自行退出的预算。
 *
 * 🔴 r2 P1-1：旧值 15_000 **大于** `DEFAULT_OPEN_TIMEOUT_MS`(10_000)，于是"建链预算的定时器
 * 没被解除"这件事在退出耗时上完全不可见（reviewer 的 M-2：删掉 `clearTimeout` 后 4 个退出
 * 机制用例仍在 10081–10085ms **通过**，唯一红点靠 silent-close 夹具的 30s 覆盖偶然兜住）。
 * 实测正常退出耗时 77–1301ms ⇒ 3_000 有 ~2.3x 余量，同时严格小于 10s 的预算：订在任何一条
 * 会吊住事件循环的定时器上，都必然红在**点名该机制的断言行**上。
 */
const EXIT_BUDGET_MS = 3_000;

let sandbox: Sandbox;
let fake: Awaited<ReturnType<typeof startFakeOneDev>>;
let silent: SilentDaemon;
let accountJson = "";

beforeAll(async () => {
	sandbox = makeSandbox("w7-client-exit-");
	fake = await startFakeOneDev((req) => {
		const slow = req.path.endsWith("/slow");
		return {
			status: 200,
			body: { id: 1, name: "alice", slow },
			...(slow ? { delayMs: SLOW_MS } : {}),
		};
	});
	writeConfig(
		sandbox.configPath,
		{ work: { server: fake.base, token: "tok-w7-client-exit-0000" } },
		"work"
	);
	await ensureDaemonInProcess(sandbox);
	silent = await startSilentDaemon();
	accountJson = JSON.stringify({
		configPath: sandbox.configPath,
		selection: { kind: "explicit", accountName: "work" },
		server: fake.base,
		login: "work",
		credential: { kind: "token" },
	});
}, 60_000);

afterAll(async () => {
	await silent?.close();
	cleanupSandbox(sandbox);
	await fake?.close();
});

interface ChildRun {
	child: ChildProcess;
	out: () => string;
	err: () => string;
}

type ChildMode = "hold" | "close" | "abort" | "silent-close" | "silent-timeout";

/**
 * 起一个子进程：真 import **编译产物** `dist/uds/client.js`，打一次真 RPC，然后脚本自然结束。
 *
 *  - `close`：显式 close()（对照）；
 *  - `hold`：按生产形态什么都不做（墓碑）；
 *  - `abort`：**取消**路径（工具被中断的真实形态）；
 *  - `silent-close`：对端 accept 却不回 hello，握手途中 close()（r1 P1-2 的可达面）；
 *  - `silent-timeout`：同一形态但不 close，只靠**建链预算**收手（r1 P1-2 的另一半）。
 */
function spawnClientChild(apiPath: string, mode: ChildMode, socketOverride?: string): ChildRun {
	const script = [
		`import { UdsOneDevClient } from ${JSON.stringify(CLIENT_ENTRY)};`,
		"const [socketPath, accountJson, apiPath, mode] = process.argv.slice(1);",
		"const emit = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');",
		"const codeOf = (err) => (err && err.cause && err.cause.code) || null;",
		"try {",
		"  const account = JSON.parse(accountJson);",
		"  if (mode === 'silent-timeout') {",
		"    // 静默 daemon：hello 永不到 ⇒ 只有建链预算能救；没有预算就是永久挂住。",
		"    const cli = new UdsOneDevClient({ socketPath, account, openTimeoutMs: 700 });",
		"    try {",
		"      await cli.get(apiPath);",
		"      emit({ ok: true, unexpectedlyResolved: true });",
		"    } catch (err) {",
		"      emit({ ok: false, code: codeOf(err) });",
		"    } finally {",
		"      cli.close();",
		"    }",
		"  } else if (mode === 'silent-close') {",
		"    // 握手途中 close()：close() 必须终止这次建连（否则 pending 永久挂着、socket 还 ref 着事件循环）。",
		"    // 预算刻意放大到 30s：close() 必须远早于预算收手，否则「是 close() 终止了建连」不可判别",
		"    // （那只是等到预算到点顺带把连接打死）。",
		"    const startedAt = Date.now();",
		"    const cli = new UdsOneDevClient({ socketPath, account, openTimeoutMs: 30000 });",
		"    const timer = setTimeout(() => cli.close(), 200);",
		"    try {",
		"      await cli.get(apiPath);",
		"      emit({ ok: false, unexpectedlyResolved: true });",
		"    } catch (err) {",
		"      emit({ ok: true, closed: true, code: codeOf(err), elapsedMs: Date.now() - startedAt });",
		"    } finally {",
		"      clearTimeout(timer);",
		"    }",
		"  } else {",
		"    const cli = new UdsOneDevClient({ socketPath, account });",
		"    if (mode === 'abort') {",
		"      // 取消路径：请求在途时 abort ⇒ 客户端本地 reject（cancel 帧照发），随后脚本自然结束。",
		"      const ac = new AbortController();",
		"      const timer = setTimeout(() => ac.abort(), 100);",
		"      let cancelled = false;",
		"      try {",
		"        await cli.get(apiPath, undefined, { signal: ac.signal });",
		"      } catch (err) {",
		"        cancelled = true;",
		"        emit({ ok: true, cancelled, message: String(err && err.message) });",
		"      } finally {",
		"        clearTimeout(timer);",
		"      }",
		"      if (!cancelled) throw new Error('abort 之后请求居然成功了');",
		"    } else {",
		"      const body = await cli.get(apiPath);",
		"      if (mode === 'close') cli.close();",
		"      // 收手之后还剩哪些活动资源：Timeout 在场 ⇒ 建链预算的定时器还钉在已握手的连接上",
		"      // （r2 P1-1 的直判据；socket 即使 unref 过也仍会在列，所以只判 Timeout，不判 socket）。",
		"      emit({ ok: true, body, resources: process.getActiveResourcesInfo() });",
		"    }",
		"  }",
		"} catch (err) {",
		"  emit({ ok: false, message: String(err && err.message) });",
		"  process.exitCode = 1;",
		"}",
	].join("\n");
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			script,
			socketOverride ?? sandbox.socketPath,
			accountJson,
			apiPath,
			mode,
		],
		{ stdio: ["ignore", "pipe", "pipe"] }
	);
	let out = "";
	let err = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		out += chunk.toString("utf8");
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		err += chunk.toString("utf8");
	});
	return { child, out: () => out, err: () => err };
}

/** 等子进程退出；超时**杀掉并返回 null**（超时就是这条守卫要抓的缺陷形态）。 */
async function waitExit(run: ChildRun, timeoutMs: number): Promise<number | null> {
	const started = Date.now();
	while (run.child.exitCode === null && Date.now() - started < timeoutMs) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	if (run.child.exitCode === null) {
		run.child.kill("SIGKILL");
		return null;
	}
	return run.child.exitCode;
}

function lastJson(run: ChildRun): Record<string, unknown> {
	const lines = run
		.out()
		.split("\n")
		.filter((line) => line.length > 0);
	if (lines.length === 0)
		throw new Error(`子进程没有输出 JSON（stderr: ${run.err().slice(0, 400)}）`);
	return JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>;
}

describe("guard: 用完 UDS 客户端之后进程必须能自己退出（pi-onedev#180）", () => {
	it("前置：墓碑 import 的 dist 不比 src 旧（单跑 vitest 前必须先 build）", () => {
		// r1 W-1：本文件的判据打在**编译产物**上。单独 `npx vitest run` 不先 build 时，
		// 子进程 import 的是旧 dist ⇒ 墓对着一份早就不存在的代码假绿。
		expect(
			existsSync(CLIENT_ENTRY),
			`缺少 ${path.relative(REPO_ROOT, CLIENT_ENTRY)}：先 npm run build 再跑本守卫`
		).toBe(true);
		const distMtime = statSync(CLIENT_ENTRY).mtimeMs;
		const srcMtime = newestSourceMtime(SRC_DIR);
		expect(
			distMtime,
			`dist/uds/client.js（${new Date(distMtime).toISOString()}）早于 src（${new Date(srcMtime).toISOString()}）：先 npm run build —— 否则墓碑对着旧产物假绿`
		).toBeGreaterThanOrEqual(srcMtime);
	});

	it(
		"对照：子进程显式 close() ⇒ 自行退出（证明夹具/管道本身不吊住进程）",
		{ timeout: 60_000 },
		async () => {
			const run = spawnClientChild("/users/me", "close");
			const code = await waitExit(run, EXIT_BUDGET_MS);
			expect(
				code,
				`子进程在 ${String(EXIT_BUDGET_MS)}ms 内没有退出（对照也挂住 ⇒ 夹具缺陷）`
			).not.toBeNull();
			expect(code).toBe(0);
			expect(lastJson(run)).toMatchObject({ ok: true });
		}
	);

	it("🔴 墓碑：生产形态（不调用 close()）⇒ 子进程必须自行退出", { timeout: 60_000 }, async () => {
		const run = spawnClientChild("/users/me", "hold");
		const code = await waitExit(run, EXIT_BUDGET_MS);
		// 子进程在 RPC 落地时就把活动资源写了出来（与"能不能退出"无关）⇒ 先判它，归因才不会错位。
		const payload = lastJson(run);
		expect(payload).toMatchObject({ ok: true, body: { name: "alice" } });
		// 🔴 r2 P1-1 的直判据：握手早已完成，预算必须已经解除。剩下的 Timeout 只可能来自
		// `open()` 没释放的那只定时器 —— 它会在 10s 后按 CONNECT_TIMEOUT 打死健康连接。
		// （socket 即使 unref 过也仍在 getActiveResourcesInfo 里，所以只判 Timeout。）
		expect(
			payload.resources as string[],
			"子进程收手之后仍有活动资源 Timeout：建链预算的定时器钉在已握手的连接上（10s 后会把健康连接按 CONNECT_TIMEOUT 打死，并吊住宿主事件循环）"
		).not.toContain("Timeout");
		// 失败信息点名机制：客户端 UDS socket 是活动 handle，或预算定时器仍在，吊住了宿主事件循环。
		expect(
			code,
			`子进程用完客户端后 ${String(EXIT_BUDGET_MS)}ms 仍未退出：UDS socket 没有 unref，或建链预算的定时器没解除（宿主事件循环被吊住，pi-onedev#180）`
		).not.toBeNull();
		expect(code).toBe(0);
	});

	it(
		"🔴 取消路径：请求被 abort 之后子进程也必须自行退出（onAbort 的回交不许漏）",
		{ timeout: 60_000 },
		async () => {
			const run = spawnClientChild("/slow", "abort");
			const code = await waitExit(run, EXIT_BUDGET_MS);
			expect(
				code,
				`abort 之后子进程 ${String(EXIT_BUDGET_MS)}ms 仍未退出：取消路径把 socket 留在 ref 状态（unrefIfIdle 漏在 onAbort）`
			).not.toBeNull();
			expect(code).toBe(0);
			expect(lastJson(run)).toMatchObject({ ok: true, cancelled: true });
		}
	);

	it(
		"🔴 负控：请求在途时子进程必须保持存活（不许无脑 unref 把在途请求丢掉）",
		{ timeout: 60_000 },
		async () => {
			const run = spawnClientChild("/slow", "hold");
			// 上游还没回（SLOW_MS）⇒ 子进程必须还活着：在途 RPC 要 ref 住事件循环。
			await new Promise((resolve) => setTimeout(resolve, SLOW_MS / 3));
			expect(
				run.child.exitCode,
				"子进程在响应到达前就退出了：在途 RPC 没有 ref 住事件循环，请求被静默丢弃"
			).toBeNull();
			const code = await waitExit(run, EXIT_BUDGET_MS);
			expect(code).toBe(0);
			expect(lastJson(run)).toMatchObject({ ok: true, body: { slow: true } });
		}
	);

	it(
		"🔴 握手挂住的 daemon + close() ⇒ 子进程必须自行退出（close 要终止在建的连接）",
		{ timeout: 60_000 },
		async () => {
			const run = spawnClientChild("/users/me", "silent-close", silent.socketPath);
			const code = await waitExit(run, EXIT_BUDGET_MS);
			expect(
				code,
				`握手途中 close() 之后子进程 ${String(EXIT_BUDGET_MS)}ms 仍未退出：close() 只清字段，没终止在握手中的 socket（r1 P1-2）`
			).not.toBeNull();
			expect(code).toBe(0);
			const payload = lastJson(run);
			expect(payload).toMatchObject({ ok: true, closed: true, code: "DAEMON_DISCONNECTED" });
			// 🔴 r2 P1-1 ①：收手必须**远早于** openTimeoutMs(30_000) 发生。旧用例只判"最终退出了"，
			// 于是"等到 30s 预算到点才收手"也能过 —— 那是预算在收手，不是 close()。
			const elapsedMs = Number(payload.elapsedMs);
			expect(Number.isFinite(elapsedMs), "子进程没有回报收手耗时（判据缺失）").toBe(true);
			expect(
				elapsedMs,
				`close() 收手耗时 ${String(elapsedMs)}ms 不比 openTimeoutMs(30000ms) 低一个量级：create 阶段的 close() 没终止在建连接（只是等预算到点）`
			).toBeLessThan(EXIT_BUDGET_MS);
		}
	);

	it(
		"🔴 静默 daemon（永不回 hello）⇒ 建链预算到点后子进程自行退出",
		{ timeout: 60_000 },
		async () => {
			const run = spawnClientChild("/users/me", "silent-timeout", silent.socketPath);
			const code = await waitExit(run, EXIT_BUDGET_MS);
			expect(
				code,
				`静默 daemon 让子进程 ${String(EXIT_BUDGET_MS)}ms 仍未退出：建链没有时间预算，握手永久 pending（r1 P1-2）`
			).not.toBeNull();
			expect(code).toBe(0);
			expect(lastJson(run)).toMatchObject({ ok: false, code: "CONNECT_TIMEOUT" });
		}
	);
});
