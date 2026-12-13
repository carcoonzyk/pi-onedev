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
import { errorEnvelope } from "../../src/errors.js";
import { cancelledError, disconnectedError } from "../../src/protocol/errors.js";
import { OneDevError } from "../../src/runtime/error.js";
import { makeClient } from "../../src/tool-runtime.js";
import {
	type FakeHandler,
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

/** 默认上游：一切请求都挂 `HOLD_MS`，于是"取消没贯通"的一方会在 hold 后成功返回。 */
const HOLD_EVERYTHING: FakeHandler = () => ({
	status: 200,
	body: [{ id: 2, number: 2, title: "leaf", state: "Open", projectId: 1 }],
	delayMs: HOLD_MS,
});

async function startWorld(prefix: string, handler: FakeHandler = HOLD_EVERYTHING): Promise<World> {
	const sandbox = makeSandbox(prefix);
	boxes.push(sandbox);
	const fake = await startFakeOneDev(handler);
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

/**
 * 等到上游真的收到第 `min` 条请求。
 *
 * `min > 1` 的用途：`onedev_issue create` 的 `resolveProject` 在 `createIssue` 的 try
 * **之外**，若在第一条（项目列表）上就取消，红的是项目解析那一层，而不是本用例点名的
 * `create.ts` 重建点 —— 那样守卫看起来覆盖了 create，其实没有。
 */
async function waitForUpstream(world: World, min = 1): Promise<void> {
	await waitFor(
		() => world.requests.length >= min,
		10_000,
		`upstream saw ${String(min)} request(s)`
	);
}

/** 端点判据：上游 socket 真的在响应头之前被关掉（本地 reject 不会命中）。 */
async function waitForUpstreamClose(world: World): Promise<void> {
	await waitFor(() => world.requests.some((r) => r.closedEarly), 5_000, "upstream observed abort");
}

type Envelope = { status?: string; code?: string; message?: string };

function envelopeOf(result: { content: Array<{ text: string }> } | undefined): Envelope {
	return JSON.parse(result?.content[0]?.text ?? "{}") as Envelope;
}

interface ToolCase {
	name: string;
	/** 用例短名（同一工具跑多个形状时区分）。 */
	shape: string;
	params: Record<string, unknown>;
	/** 取消必须落在第 `minRequests` 条（及之后）的在途请求上，默认第 1 条。 */
	minRequests?: number;
	/** 需要第一条请求先成功时换一份上游应答（默认：全部挂 HOLD_MS）。 */
	handler?: FakeHandler;
}

/**
 * 8 叶 × 多种形状（pi-onedev#214 起 act 已五面拆出：pull/build/plan/meta/attach 各自成叶）。
 * **list 形状不足以覆盖整族重建点**（review P1-1）：第一轮每个工具
 * 只跑了一个 list 动作，恰好走保留 cause 的 `query.ts`，于是 `addComment` / `createIssue`
 * / `logIssueWork` / `listIssueChanges` 这些"非 list"业务仍在丢 cause 时，四条用例全绿。
 * 故每个工具至少再钉一条非 list 动作作为防退化哨兵。
 */
const TOOL_CASES: ToolCase[] = [
	{
		name: "onedev_issue",
		shape: "get",
		params: { action: "get", ref: "demo/proj#2" },
	},
	{
		name: "onedev_comment",
		shape: "list",
		params: { action: "list", ref: "demo/proj#2" },
	},
	{
		name: "onedev_frontier",
		shape: "frontier",
		params: { project: "demo/proj" },
	},
	// pi-onedev#214：五面拆出后的四个新叶（迁移不改语义，只把调用面搬过来）。
	{
		name: "onedev_pull",
		shape: "pull:list",
		params: { limit: 5 },
	},
	{
		name: "onedev_build",
		shape: "build:list",
		params: { limit: 5 },
	},
	{
		name: "onedev_meta",
		shape: "context:whoami",
		params: { action: "context", contextAction: "whoami" },
	},
	{
		// 附件先读本机文件、再解析工单：取消点落在第一个上游请求上（文件读取是本地同步段）。
		name: "onedev_attach",
		shape: "attach",
		params: { ref: "demo/proj#2", attachmentPath: "package.json" },
	},
	{
		// pi-onedev#213：`link` 已回并到 `onedev_issue`（同工单域、同信封），取消接线跟着搬。
		name: "onedev_issue",
		shape: "link:list",
		params: { action: "link", linkAction: "list", ref: "demo/proj#1" },
	},
	// —— 非 list 哨兵（review P1-1）——
	{
		name: "onedev_comment",
		shape: "comment:add",
		params: { action: "add", ref: "demo/proj#2", content: "取消哨兵" },
	},
	{
		name: "onedev_issue",
		shape: "issue:create",
		params: { action: "create", project: "demo/proj", title: "取消哨兵" },
		// ① GET /~api/projects（项目解析，在 createIssue 的 try **之外**）② POST /~api/issues（靶点）
		minRequests: 2,
		handler: (req) =>
			req.method === "POST" && req.path.endsWith("/issues")
				? { status: 200, body: 41, delayMs: HOLD_MS }
				: { status: 200, body: [{ id: 1, name: "proj", path: "demo/proj" }] },
	},
	{
		name: "onedev_plan",
		shape: "worklog:log",
		params: { action: "worklog", worklogAction: "log", ref: "demo/proj#2", minutes: 30 },
	},
	{
		name: "onedev_plan",
		shape: "audit",
		params: { action: "audit", ref: "demo/proj#2" },
	},
	// 🔴 review r2 / P1-1：`addLink` 的 catch 曾经用 `const msg = translateError(err)` 中转
	// （字面量 census 抓不到），于是这条**写**路径上按 Esc ⇒ 信封 UNKNOWN。这里取消点落在
	// 真正的 POST 上（GET 解析 source/target 先放行），判据仍是信封 code。
	{
		name: "onedev_issue",
		shape: "link:add",
		params: {
			action: "link",
			linkAction: "add",
			source: "demo/proj#2",
			target: "demo/proj#1",
			relation: "blocked_by",
		},
		// ① GET 解析 source ② GET 解析 target ③ POST /issue-links（靶点，落在 addLink 的 try 内）
		minRequests: 3,
		handler: (req) =>
			req.method === "POST" && req.path.endsWith("/issue-links")
				? { status: 200, body: 91, delayMs: HOLD_MS }
				: {
						status: 200,
						body: [
							{ id: 1, number: 1, title: "a", state: "Open", projectId: 1 },
							{ id: 2, number: 2, title: "b", state: "Open", projectId: 1 },
						],
					},
	},
];

describe("guard: 工具 execute 的取消贯通（UDS 全链）", () => {
	it.each(TOOL_CASES)(
		"$name（$shape）的第三形参 abort ⇒ 上游提前关闭 + 工具返回结构化取消（不是 fetch failed）",
		{ timeout: 40_000 },
		async (testCase: ToolCase) => {
			const { name, shape, params } = testCase;
			const world = await startWorld(
				`w5-cx-${name.replace("onedev_", "")}-${shape.replace(/[:]/g, "-")}-`,
				testCase.handler
			);
			const tools = await collectToolExecutors(ENTRY);
			const runTool = tools.get(name);
			expect(runTool, `注册面缺少工具 ${name}`).toBeDefined();
			const ac = new AbortController();
			const pending = runTool?.(`cancel-${shape}`, params, ac.signal);
			if (pending === undefined) throw new Error(`工具 ${name} 没有返回 promise`);
			await waitForUpstream(world, testCase.minRequests ?? 1);
			ac.abort();
			const envelope = envelopeOf(await pending);
			expect(envelope.status).toBe("error");
			// 🔴 pi-onedev#181：决议 #168 §2 的原文是「daemon 崩溃为 DAEMON_DISCONNECTED，**不与
			// 取消混为 fetch failed**」——即取消与断连必须是两个不同的事实。调用方只看得到信封
			// （cause 不进行信封），所以「按了 Esc」只能从 code 上分支；这条断言是那个契约的**唯一**
			// 机器可读判据（只断 message 含 cancel 时，code 回落 UNKNOWN 仍然全绿 —— 真机 T5
			// 就是这么漏掉的）。断连那一侧见本文件末尾的配对负控。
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

describe("guard: 取消与断连是两条不同的事实（配对负控，review P2-5）", () => {
	it("🔴 断连（DAEMON_DISCONNECTED）的信封 code 恒不是 CANCELLED（当前 UPSTREAM）", () => {
		const err = disconnectedError("backend closed the connection");
		// 病因面：断连有**自己的**码，不与取消同码。
		expect(err.cause?.code).toBe("DAEMON_DISCONNECTED");
		expect(err.cause?.phase).toBe("connect");
		// 信封面：调用方唯一可分支的字段。传输失败落 UPSTREAM 可接受，但**绝不能**落
		// CANCELLED —— 否则"上游挂了"会被读成"我按了 Esc"，而两者的行动路线完全相反
		// （重试/换实例 vs 不要重放写请求）。变异：把 envelopeCode 的 DAEMON_DISCONNECTED
		// 也映射成 CANCELLED ⇒ 本行红。
		const envelope = errorEnvelope(err);
		expect(envelope.code).toBe("UPSTREAM");
		expect(envelope.code).not.toBe("CANCELLED");
	});

	it("对照：取消的信封 code 是 CANCELLED（同一份 errorEnvelope 判据，两个答案）", () => {
		expect(errorEnvelope(cancelledError()).code).toBe("CANCELLED");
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
