/**
 * 守卫：execute 的 AbortSignal 贯通到底（pi-onedev#175；决议 #168 §2「取消链」）。
 *
 * 病史：工具 `execute` 的第 2 个形参是 params，**第 3 个**才是 `AbortSignal | undefined`
 * （本地 Pi 类型 `core/extensions/types.d.ts`，见 #168 的事实校正）。W5 之前四个工具的签名
 * 只有两个形参，Codemode 高阶导出也没有取消入口 —— 于是 signal 在工具层就被丢掉了，
 * 取消只能靠"进程退出"。
 *
 * 判据打在**上游 HTTP 的 socket 事实**上（不是"本地 promise reject 了"）：
 *   1. 四个工具：`execute(_id, params, signal)` 取到 signal ⇒ 真 daemon ⇒ 假上游在写完响应头
 *      之前观测到连接关闭 ⇒ 工具返回结构化取消信封（message 是 CANCELLED 文案，
 *      **不是** `fetch failed` 那种未分类裸错）。**逐个工具**断言：只钉 `onedev_issue`
 *      时，另外三个丢 signal 只会红在 golden 的 `executeDigest`，而标准修复流
 *      `npm run gen:golden` 会把那条回归洗白（reviewer R1 / W-2）。
 *   2. 客户端：`makeClient(account, signal)` 绑定的信号对**之后每一个** request 生效。
 *   3. Codemode 三个高阶导出（`decompose` / `getTree` / `closeBatch`）的第 4 个形参自己是
 *      通路：传给它们的 cli **没有**绑定信号，内部调用（resolveIssue/getIssue/listLinks/
 *      transitionIssue…）必须拿到它。只钉 getTree 时，decompose/closeBatch 的接线删掉后
 *      全套用例仍绿（reviewer R1 / P1-1 实测：M-2 变异 ⇒ 3/3 + 4/4 全绿）。
 *
 * 🔴 变异自证（每条都做过可编译破坏 → 精确红 → 原子还原，见证据目录）：
 *   - 任一工具的 `makeClient(params.account, signal)` 改回 `makeClient(params.account)`；
 *   - `decompose` / `closeBatch` 去掉 `withCallSignal(cli, signal)`；
 *   - 上述两种破坏都会让对应用例红在「上游没有提前关闭」或「返回的不是取消」。
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { closeBatch, decompose, getTree } from "../../src/codemode.js";
import { OneDevError } from "../../src/runtime/error.js";
import { makeClient } from "../../src/tool-runtime.js";
import {
	type Sandbox,
	cleanupSandbox,
	makeSandbox,
	startFakeOneDev,
	waitFor,
	writeConfig,
} from "../support/daemon-harness.js";
import { collectToolExecutors } from "../support/tool-surface-snapshot.js";

const ENTRY = new URL("../../dist/index.js", import.meta.url).href;
const SRC = path.resolve(import.meta.dirname, "../../src");
/** 上游在响应头之前挂多久：足够长，让"取消没贯通"的一方在 hold 之后**成功返回**（行为判据）。 */
const HOLD_MS = 800;

const boxes: Sandbox[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
	for (const close of closers.splice(0).reverse()) close();
	vi.unstubAllEnvs();
	for (const box of boxes.splice(0)) cleanupSandbox(box);
});

interface World {
	sandbox: Sandbox;
	requests: Array<{ method: string; path: string; closedEarly: boolean }>;
	close(): Promise<void>;
}

async function startWorld(prefix: string): Promise<World> {
	const sandbox = makeSandbox(prefix);
	boxes.push(sandbox);
	const fake = await startFakeOneDev(() => ({
		status: 200,
		body: [{ id: 2, number: 2, title: "leaf", state: "Open", projectId: 1 }],
		delayMs: HOLD_MS,
	}));
	writeConfig(sandbox.configPath, { work: { server: fake.base, token: "tok-cancel" } }, "work");
	vi.stubEnv("PI_ONEDEV_CONFIG_FILE", sandbox.configPath);
	vi.stubEnv("PI_ONEDEV_SOCKET_PATH", sandbox.socketPath);
	vi.stubEnv("PI_ONEDEV_TOKEN", "");
	return {
		sandbox,
		requests: fake.requests,
		// 🔴 先收 daemon 再收假上游：daemon 的出站连接池会一直握着到上游的 keep-alive 连接，
		// 反过来先关 server 就要白等它（实测每条用例 +4s，纯 teardown 开销）。
		close: async () => {
			cleanupSandbox(sandbox);
			await fake.close();
		},
	};
}

function causeCode(err: unknown): string | undefined {
	return err instanceof OneDevError ? err.cause?.code : undefined;
}

async function waitForUpstream(world: World): Promise<void> {
	await waitFor(() => world.requests.length >= 1, 10_000, "upstream saw a request");
}

/** 端点判据：上游 socket 真的在响应头之前被关掉（本地 reject 不会命中）。 */
async function waitForUpstreamClose(world: World): Promise<void> {
	await waitFor(() => world.requests.some((r) => r.closedEarly), 5_000, "upstream observed abort");
}

type Envelope = { status?: string; code?: string; message?: string };

function envelopeOf(result: { content: Array<{ text: string }> } | undefined): Envelope {
	return JSON.parse(result?.content[0]?.text ?? "{}") as Envelope;
}

/**
 * 四个工具各取一个"进来就发一条上游请求"的业务动作。取消必须在这**一条**请求上生效，
 * 因而四个工具共用同一套判据（不是只钉 onedev_issue）。
 */
const TOOL_CASES: Array<[name: string, params: Record<string, unknown>]> = [
	["onedev_issue", { action: "get", ref: "demo/proj#2" }],
	["onedev_comment", { action: "list", ref: "demo/proj#2" }],
	["onedev_ready", { project: "demo/proj" }],
	["onedev_act", { action: "link", linkAction: "list", ref: "demo/proj#1" }],
];

describe("guard: 工具 execute 的取消贯通（UDS 全链）", () => {
	it.each(TOOL_CASES)(
		"%s 的第三形参 abort ⇒ 上游提前关闭 + 工具返回结构化取消（不是 fetch failed）",
		{ timeout: 40_000 },
		async (name, params) => {
			const world = await startWorld(`w5-cx-${name}-`);
			const tools = await collectToolExecutors(ENTRY);
			const runTool = tools.get(name);
			expect(runTool, `注册面缺少工具 ${name}`).toBeDefined();
			const ac = new AbortController();
			const pending = runTool?.(`cancel-${name}`, params, ac.signal);
			if (pending === undefined) throw new Error(`工具 ${name} 没有返回 promise`);
			await waitForUpstream(world);
			ac.abort();
			const envelope = envelopeOf(await pending);
			expect(envelope.status).toBe("error");
			// 🔴 pi-onedev#181：#168 §2 的原文验收是「CANCELLED 与 DAEMON_DISCONNECTED 必须是
			// 两个可区分的 code」。调用方只看得到信封（cause 不进行信封），所以「按了 Esc」只能
			// 从 code 上分支；这条断言是那个契约的**唯一**机器可读判据（只断 message 含 cancel
			// 时，code 回落 UNKNOWN 仍然全绿 —— 真机 T5 就是这么漏掉的）。
			expect(envelope.code).toBe("CANCELLED");
			expect(envelope.message ?? "").not.toContain("fetch failed");
			expect((envelope.message ?? "").toLowerCase()).toContain("cancel");
			await waitForUpstreamClose(world);
			await world.close();
		}
	);

	it(
		"makeClient(account, signal)：绑定信号对该客户端之后每个请求生效（结构化 cause=CANCELLED）",
		{ timeout: 40_000 },
		async () => {
			const world = await startWorld("w5-cx-client-");
			const ac = new AbortController();
			const cli = await makeClient(undefined, ac.signal);
			closers.push(() => (cli as unknown as { close(): void }).close());
			const inflight = cli.get("/issues", { offset: 0, count: 1 });
			await waitForUpstream(world);
			ac.abort();
			const err = await inflight.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(OneDevError);
			expect(causeCode(err)).toBe("CANCELLED");
			// 信封面（调用方唯一可分支的字段）与病因面同源：两处都必须是 CANCELLED。
			expect((err as OneDevError).code).toBe("CANCELLED");
			expect((err as OneDevError).cause?.phase).toBe("request");
			await waitForUpstreamClose(world);
			await world.close();
		}
	);
});

describe("guard: Codemode 三个高阶导出的取消通路（cli 自身未绑定信号）", () => {
	it(
		"getTree：第 4 形参是通路，内部调用（getIssue/listLinks）拿到它",
		{ timeout: 40_000 },
		async () => {
			const world = await startWorld("w5-cx-codemode-");
			const cli = await makeClient(undefined);
			closers.push(() => (cli as unknown as { close(): void }).close());
			const ac = new AbortController();
			const inflight = getTree(cli, "demo/proj#2", undefined, ac.signal);
			await waitForUpstream(world);
			ac.abort();
			const err = await inflight.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(OneDevError);
			expect(causeCode(err)).toBe("CANCELLED");
			await waitForUpstreamClose(world);
			await world.close();
		}
	);

	it("decompose：第 5 形参是通路（resolveIssue 这一步就取消）", { timeout: 40_000 }, async () => {
		const world = await startWorld("w5-cx-decompose-");
		const cli = await makeClient(undefined);
		closers.push(() => (cli as unknown as { close(): void }).close());
		const ac = new AbortController();
		const inflight = decompose(cli, "demo/proj#2", [{ title: "child" }], undefined, ac.signal);
		await waitForUpstream(world);
		ac.abort();
		const err = await inflight.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OneDevError);
		expect(causeCode(err)).toBe("CANCELLED");
		await waitForUpstreamClose(world);
		await world.close();
	});

	it(
		"closeBatch：第 4 形参是通路（批内条目以取消文案失败，不是「成功关单」）",
		{ timeout: 40_000 },
		async () => {
			const world = await startWorld("w5-cx-closebatch-");
			const cli = await makeClient(undefined);
			closers.push(() => (cli as unknown as { close(): void }).close());
			const ac = new AbortController();
			const inflight = closeBatch(cli, ["demo/proj#2"], { defaultProject: "demo/proj" }, ac.signal);
			await waitForUpstream(world);
			ac.abort();
			const result = await inflight;
			expect(result.failed, `取消被吞成了成功：${JSON.stringify(result)}`).toBe(1);
			const item = result.results[0];
			expect("message" in item ? item.message : "").toMatch(/cancel/i);
			await waitForUpstreamClose(world);
			await world.close();
		}
	);

	it("census：三个导出各自的函数体内都有 withCallSignal(cli, signal)（删一处即红）", () => {
		const source = readFileSync(path.join(SRC, "codemode.ts"), "utf8");
		const slingCount = source.match(/withCallSignal\(/g)?.length ?? 0;
		expect(slingCount, "src/codemode.ts 的 withCallSignal 调用点数变了").toBe(3);
		for (const fn of ["decompose", "getTree", "closeBatch"]) {
			expect(exportedBody(source, fn), `${fn} 内没有接 withCallSignal`).toContain(
				"withCallSignal(cli, signal)"
			);
		}
	});
});

/** 取某个 `export [async] function <name>(` 到下一个导出函数之间的源码（census 的定位手段）。 */
function exportedBody(source: string, name: string): string {
	const start = source.search(new RegExp(`export (?:async )?function ${name}\\(`));
	if (start < 0) throw new Error(`找不导出函数 ${name}`);
	const rest = source.slice(start);
	const next = rest.slice(1).search(/\nexport (?:async )?function /);
	return next < 0 ? rest : rest.slice(0, next + 1);
}
