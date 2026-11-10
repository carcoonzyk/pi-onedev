/**
 * 传输**薄差分探针**：四个工具经 `makeClient()` 默认走 UDS，业务结果与 Direct 逐字段相等
 * （pi-onedev#175 轮 3；地图 #163 / 决议 #165 §4）。
 *
 * ---------------------------------------------------------------------------
 * 为什么只剩四条调用（轮 2 的 10 条矩阵已被地图裁决否决）
 * ---------------------------------------------------------------------------
 * 轮 2 把这里扩成"四工具多动作 + 错误信封"的 10 条矩阵，并让全部既有业务用例继续钉 Direct；
 * 地图裁决（pi-onedev#175 comment 9263）判为**第二套业务断言**：既有业务回归必须自己跑在
 * 真 UDS 上（`test/support/business-runtime-fixture.ts`），矩阵只回答"换传输后同一次业务
 * 调用的结果是否逐字段相同"。故每个工具保留**一条**代表调用。
 *
 * 错误信封、取消、零-op 预检、Codemode 行为都在**自己的守卫**里（transport-defaults /
 * tool-cancellation / business-uds-transport），不在这里复制。
 *
 * 判据仍打在真实链路上：
 *  1. 真 daemon 子进程（W3 的 daemon-harness 起 `dist/daemon/main.js`）+ 真 HTTP 假上游；
 *     工具的 `execute` 是真的注册面（`dist/index.js` → `registerTool`）。
 *  2. 同一个假上游、同一份夹具：Direct 跑一遍、UDS 跑一遍，比较**工具返回文本**与
 *     **上游请求序列**（写操作不参与，避免第二轮读到第一轮的效果）。
 *  3. 传输归属可证：UDS 侧 daemon socket 真的出现；Direct 侧 `makeClient()` 返回的是
 *     `DirectOneDevClient`（显式 `PI_ONEDEV_TRANSPORT=direct`，这是差分探针的唯一合法用途）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DirectOneDevClient } from "../src/client.js";
import { makeClient } from "../src/tool-runtime.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import {
	type Sandbox,
	cleanupSandbox,
	makeSandbox,
	socketExists,
	writeConfig,
} from "./support/daemon-harness.js";
import { type FakeIssueServer, startFakeIssueServer } from "./support/fake-issue-server.js";
import { collectToolExecutors } from "./support/tool-surface-snapshot.js";
import { allowExplicitTransportSwitch } from "./support/transport-pin-gate.js";

const ENTRY = new URL("../dist/index.js", import.meta.url).href;

/** 同一个夹具世界：一张地图根 + 一个叶子 + 一条 Sub Issues 边 + 一条评论。 */
const FIXTURE = {
	issues: [
		{
			id: 1,
			number: 1,
			title: "map root",
			state: "Open",
			projectPath: "demo/proj",
			type: ["map"],
		},
		{
			id: 2,
			number: 2,
			title: "leaf task",
			state: "Open",
			projectPath: "demo/proj",
			comments: [{ id: 1, userId: 7, date: "2026-11-10T00:00:00Z", content: "hello" }],
		},
	],
	links: [{ id: 10, sourceId: 1, targetId: 2, specId: 1 }],
};

/** 每个工具**一条**代表调用（只读：两趟不会互相污染夹具状态）。 */
const CALLS: Array<[string, Record<string, unknown>]> = [
	["onedev_issue", { action: "get", ref: "demo/proj#1" }],
	["onedev_comment", { action: "list", ref: "demo/proj#2" }],
	["onedev_ready", { project: "demo/proj" }],
	["onedev_act", { action: "link", linkAction: "list", ref: "demo/proj#1" }],
];

interface World {
	sandbox: Sandbox;
	fake: FakeIssueServer;
}

const worlds: World[] = [];

// 🔴 显式 opt-out（pi-onedev#175 轮 5）：薄差分探针必须亲手把传输切到 Direct 再切回 UDS，
// 这是被测行为本身（不是业务回归绕开生产默认）。作用域 = 本文件每个用例，setup 的 afterEach 复位。
beforeEach(() => allowExplicitTransportSwitch("Direct/UDS 薄差分探针（显式切换，非业务回归）"));

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const world of worlds.splice(0)) {
		// 先收 daemon 再收假上游：daemon 的出站池会一直握着到上游的 keep-alive 连接，
		// 反过来先 stop 假上游就要白等它（实测每条用例 +4s，纯 teardown 开销）。
		cleanupSandbox(world.sandbox);
		await world.fake.stop();
	}
});

async function startWorld(prefix: string): Promise<World> {
	const sandbox = makeSandbox(prefix);
	const fake = await startFakeIssueServer({
		issues: FIXTURE.issues.map((i) => ({ ...i })),
		links: [...FIXTURE.links],
	});
	writeConfig(sandbox.configPath, { work: { server: fake.base, token: "tok-matrix" } }, "work");
	const world = { sandbox, fake };
	worlds.push(world);
	return world;
}

/** 把进程环境指向某个世界（`makeClient` 的唯一输入就是 config + daemon 路径）。 */
function pointEnvAt(world: World, transport: "uds" | "direct"): void {
	vi.stubEnv("PI_ONEDEV_CONFIG_FILE", world.sandbox.configPath);
	vi.stubEnv("PI_ONEDEV_SOCKET_PATH", world.sandbox.socketPath);
	vi.stubEnv("PI_ONEDEV_TOKEN", "");
	vi.stubEnv("PI_ONEDEV_TRANSPORT", transport === "direct" ? "direct" : "");
}

async function runCalls(): Promise<Array<{ name: string; text: string }>> {
	const executors = await collectToolExecutors(ENTRY);
	const out: Array<{ name: string; text: string }> = [];
	for (const [index, [name, params]] of CALLS.entries()) {
		const runTool = executors.get(name);
		if (runTool === undefined) throw new Error(`注册面缺少工具 ${name}`);
		const result = await runTool(`matrix-${String(index)}`, params);
		out.push({ name, text: result.content[0]?.text ?? "" });
	}
	return out;
}

describe("传输差分探针：四工具 UDS ≡ Direct（pi-onedev#175）", () => {
	it(
		"默认 makeClient 返回 UdsOneDevClient（真 daemon），PI_ONEDEV_TRANSPORT=direct 才是直连",
		{ timeout: 40_000 },
		async () => {
			const udsWorld = await startWorld("w5-matrix-uds-");
			pointEnvAt(udsWorld, "uds");
			const udsClient = await makeClient(undefined);
			try {
				expect(udsClient).toBeInstanceOf(UdsOneDevClient);
				expect(udsClient).not.toBeInstanceOf(DirectOneDevClient);
				await udsClient.get("/issues", { offset: 0, count: 1, query: '"Project" is "demo/proj"' });
				expect(socketExists(udsWorld.sandbox)).toBe(true);
			} finally {
				(udsClient as unknown as { close(): void }).close();
			}

			const directWorld = await startWorld("w5-matrix-direct-");
			pointEnvAt(directWorld, "direct");
			const directClient = await makeClient(undefined);
			try {
				expect(directClient).toBeInstanceOf(DirectOneDevClient);
			} finally {
				(directClient as unknown as { dispose(): void }).dispose();
			}
		}
	);

	it("每个工具一条代表调用：返回文本与上游请求序列逐条相等", { timeout: 60_000 }, async () => {
		const world = await startWorld("w5-matrix-");
		pointEnvAt(world, "direct");
		const directResults = await runCalls();
		const directRequests = world.fake.requests.map((r) => `${r.method} ${r.path}`);
		world.fake.reset();

		pointEnvAt(world, "uds");
		const udsResults = await runCalls();
		const udsRequests = world.fake.requests.map((r) => `${r.method} ${r.path}`);

		// 逐工具、逐字段（JSON 文本本身就是工具返回契约的形状）。
		expect(udsResults.map((r) => r.name)).toEqual(directResults.map((r) => r.name));
		for (const [index, result] of udsResults.entries()) {
			const direct = directResults[index];
			expect(result.text, `${result.name} 的 UDS 返回与 Direct 不同`).toBe(direct.text);
			// 防空集恒真：结果必须是真的可解析载荷（不是"两边都空"）。
			expect(
				() => JSON.parse(result.text) as unknown,
				`${result.name} 返回的不是 JSON`
			).not.toThrow();
			expect(result.text).not.toContain('"status": "error"');
		}

		// 传输归属：UDS 侧真的经过 daemon socket；两边的 HTTP 请求序列逐条相同。
		expect(socketExists(world.sandbox)).toBe(true);
		expect(udsRequests.length).toBeGreaterThan(0);
		expect(udsRequests).toEqual(directRequests);
	});
});
