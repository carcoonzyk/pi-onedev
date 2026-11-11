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

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLIENT_ENTRY = path.join(REPO_ROOT, "dist", "uds", "client.js");

/** 慢路径的上游延迟：负控要一个**确定**的在途窗口，不用 sleep 猜时序。 */
const SLOW_MS = 1200;
/** 子进程自行退出的预算（node 启动 + 一次真实 RPC 的量级是百毫秒）。 */
const EXIT_BUDGET_MS = 15_000;

let sandbox: Sandbox;
let fake: Awaited<ReturnType<typeof startFakeOneDev>>;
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
	accountJson = JSON.stringify({
		configPath: sandbox.configPath,
		selection: { kind: "explicit", accountName: "work" },
		server: fake.base,
		login: "work",
		credential: { kind: "token" },
	});
}, 60_000);

afterAll(async () => {
	cleanupSandbox(sandbox);
	await fake?.close();
});

interface ChildRun {
	child: ChildProcess;
	out: () => string;
	err: () => string;
}

/**
 * 起一个子进程：真 import **编译产物** `dist/uds/client.js`，打一次真 RPC，然后脚本自然结束。
 * `mode === "close"` 是唯一的区别：显式 close()（对照），否则按生产形态什么都不做（墓碑）；
 * `mode === "abort"` 走**取消**路径（工具被中断的真实形态）：取消后同样不许留下 ref 住的 socket。
 */
function spawnClientChild(apiPath: string, mode: "hold" | "close" | "abort"): ChildRun {
	const script = [
		`import { UdsOneDevClient } from ${JSON.stringify(CLIENT_ENTRY)};`,
		"const [socketPath, accountJson, apiPath, mode] = process.argv.slice(1);",
		"try {",
		"  const cli = new UdsOneDevClient({ socketPath, account: JSON.parse(accountJson) });",
		"  if (mode === 'abort') {",
		"    // 取消路径：请求在途时 abort ⇒ 客户端本地 reject（cancel 帧照发），随后脚本自然结束。",
		"    const ac = new AbortController();",
		"    const timer = setTimeout(() => ac.abort(), 100);",
		"    let cancelled = false;",
		"    try {",
		"      await cli.get(apiPath, undefined, { signal: ac.signal });",
		"    } catch (err) {",
		"      cancelled = true;",
		"      process.stdout.write(JSON.stringify({ ok: true, cancelled, message: String(err && err.message) }) + '\\n');",
		"    } finally {",
		"      clearTimeout(timer);",
		"    }",
		"    if (!cancelled) throw new Error('abort 之后请求居然成功了');",
		"  } else {",
		"    const body = await cli.get(apiPath);",
		"    if (mode === 'close') cli.close();",
		"    process.stdout.write(JSON.stringify({ ok: true, body }) + '\\n');",
		"  }",
		"} catch (err) {",
		"  process.stdout.write(JSON.stringify({ ok: false, message: String(err && err.message) }) + '\\n');",
		"  process.exitCode = 1;",
		"}",
	].join("\n");
	const child = spawn(
		process.execPath,
		["--input-type=module", "-e", script, sandbox.socketPath, accountJson, apiPath, mode],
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
		// 失败信息点名机制：客户端 UDS socket 是活动 handle，吊住了宿主事件循环。
		expect(
			code,
			`子进程用完客户端后 ${String(EXIT_BUDGET_MS)}ms 仍未退出：UDS socket 没有 unref，宿主事件循环被吊住（pi-onedev#180）`
		).not.toBeNull();
		expect(code).toBe(0);
		expect(lastJson(run)).toMatchObject({ ok: true, body: { name: "alice" } });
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
});
