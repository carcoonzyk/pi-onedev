/**
 * 守卫：execute 的 AbortSignal 贯通到底（pi-onedev#175；决议 #168 §2「取消链」）。
 *
 * 病史：工具 `execute` 的第 2 个形参是 params，**第 3 个**才是 `AbortSignal | undefined`
 * （本地 Pi 类型 `core/extensions/types.d.ts`，见 #168 的事实校正）。W5 之前四个工具的签名
 * 只有两个形参，Codemode 高阶导出也没有取消入口 —— 于是 signal 在工具层就被丢掉了，
 * 取消只能靠"进程退出"。
 *
 * 判据打在**上游 HTTP 的 socket 事实**上（不是"本地 promise reject 了"）：
 *   1. 工具：`execute(_id, params, signal)` 取到 signal ⇒ 真 daemon ⇒ 假上游在写完响应头
 *      之前观测到连接关闭 ⇒ 工具返回结构化取消信封（message 是 CANCELLED 文案，
 *      **不是** `fetch failed` 那种未分类裸错）。
 *   2. 客户端：`makeClient(account, signal)` 绑定的信号对**之后每一个** request 生效。
 *   3. Codemode：`getTree(cli, ref, project, signal)` 的第 4 个形参自己是通路（这里的 cli
 *      **没有**绑定信号），内部调用（getIssue/listLinks）必须拿到它。
 *
 * 🔴 变异自证：把任一工具的 `makeClient(params.account, signal)` 改回
 * `makeClient(params.account)`（可编译）⇒ 该用例红在"上游没有提前关闭 + 工具返回了业务成功"。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { getTree } from "../../src/codemode.js";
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
/** 上游在响应头之前挂多久：足够长，让"取消没贯通"的一方在 hold 之后**成功返回**（行为判据）。 */
const HOLD_MS = 900;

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
	vi.stubEnv("PI_ONEDEV_TRANSPORT", "");
	return { sandbox, requests: fake.requests, close: () => fake.close() };
}

function causeCode(err: unknown): string | undefined {
	return err instanceof OneDevError ? err.cause?.code : undefined;
}

async function waitForUpstream(world: World): Promise<void> {
	await waitFor(() => world.requests.length >= 1, 10_000, "upstream saw a request");
}

describe("guard: 工具 execute 的取消贯通（UDS 全链）", () => {
	it(
		"onedev_issue 的第三形参 abort ⇒ 上游提前关闭 + 工具返回结构化 CANCELLED（不是 fetch failed）",
		{ timeout: 40_000 },
		async () => {
			const world = await startWorld("w5-cx-tool-");
			const tools = await collectToolExecutors(ENTRY);
			const runTool = tools.get("onedev_issue");
			expect(runTool).toBeDefined();
			const ac = new AbortController();
			const pending = runTool?.("cancel-tool", { action: "get", ref: "demo/proj#2" }, ac.signal);
			await waitForUpstream(world);
			ac.abort();
			const result = await pending;
			const envelope = JSON.parse(result?.content[0]?.text ?? "{}") as {
				status?: string;
				code?: string;
				message?: string;
			};
			expect(envelope.status).toBe("error");
			expect(envelope.message ?? "").not.toContain("fetch failed");
			expect((envelope.message ?? "").toLowerCase()).toContain("cancel");
			// 终点判据：上游 socket 真的在响应头之前被关掉（本地 reject 不会命中）。
			await waitFor(
				() => world.requests.some((r) => r.closedEarly),
				5_000,
				"upstream observed the abort"
			);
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
			expect((err as OneDevError).cause?.phase).toBe("request");
			await waitFor(
				() => world.requests.some((r) => r.closedEarly),
				5_000,
				"upstream observed the abort"
			);
			await world.close();
		}
	);

	it(
		"Codemode getTree 的第 4 形参是通路：cli 未绑定信号时也能取消内部调用",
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
			await waitFor(
				() => world.requests.some((r) => r.closedEarly),
				5_000,
				"upstream observed the abort"
			);
			await world.close();
		}
	);
});
