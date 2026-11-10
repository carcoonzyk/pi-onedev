/**
 * 传输矩阵：四个工具经 `makeClient()` 默认走 **UDS**，业务结果与 Direct **逐字段相等**
 * （pi-onedev#175；地图 #163 / 决议 #165「四工具与 Codemode 共用 makeClient 返回的远程客户端」）。
 *
 * 三条判据，全部打在真实链路上：
 *  1. **真实 daemon 子进程**（W3 的 `daemon-harness` 起 `dist/daemon/main.js`）+ 真 HTTP 假上游；
 *     工具的 `execute` 是真的注册面（`dist/index.js` → `registerTool`），不是另造的调用壳。
 *  2. **两套完全相同的夹具世界**（两个独立假上游、两份相同 fixture）：Direct 模式跑一套、
 *     UDS 模式跑一套，再比较两边的**工具返回文本**。因此写操作也参与比较（评论 id 从 1 起，
 *     两边同源），不需要为远程路径复制第二套业务断言。
 *  3. **传输归属可证**：UDS 侧 daemon socket 真的出现、假上游真的收到请求；Direct 侧
 *     `makeClient()` 返回的是 `DirectOneDevClient`。若 `makeClient` 静默回退直连，
 *     第二条断言先红，结果比较也会因 socket 不存在而失去意义。
 *
 * 既有业务用例继续用 `DirectOneDevClient` 对着假服务端跑（它们验业务，不验传输）；
 * 本文件只回答"换传输之后业务结果是否**逐字段**相同"。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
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

/** 四个工具的业务调用；最后一条是写（update title 走 POST /issues/{id}/title）。 */
const CALLS: Array<[string, Record<string, unknown>]> = [
	["onedev_issue", { action: "get", ref: "demo/proj#1" }],
	["onedev_comment", { action: "list", ref: "demo/proj#2" }],
	["onedev_ready", { project: "demo/proj" }],
	["onedev_act", { action: "link", linkAction: "list", ref: "demo/proj#1" }],
	// 写操作取**幂等**值：两套传输共用一个假上游，改值会让第二轮的读断言比到第一轮的写效果。
	["onedev_issue", { action: "update", ref: "demo/proj#2", title: "leaf task" }],
];

interface World {
	sandbox: Sandbox;
	fake: FakeIssueServer;
}

const worlds: World[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const world of worlds.splice(0)) {
		await world.fake.stop();
		cleanupSandbox(world.sandbox);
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
		const requestId = `matrix-${String(index)}`;
		const result = await runTool(requestId, params);
		out.push({ name, text: result.content[0]?.text ?? "" });
	}
	return out;
}

describe("传输矩阵：四工具 UDS ≡ Direct（pi-onedev#175）", () => {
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

	it(
		"四个工具的业务返回逐字段相等（含一条写请求），且都真的打到了上游",
		{ timeout: 60_000 },
		async () => {
			// 同一个假上游、同一个夹具世界：否则 webUrl 里的端口不同，比较会变成"比端口"。
			const world = await startWorld("w5-matrix-b-");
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
				// 防空集恒真：结果必须是真业务载荷（JSON），不是统一的错误信封。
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
			// 写请求（update title）两边都真的发出去了。
			expect(directRequests.filter((r) => r.startsWith("POST"))).toEqual([
				"POST /~api/issues/2/title",
			]);
			expect(udsRequests.filter((r) => r.startsWith("POST"))).toEqual([
				"POST /~api/issues/2/title",
			]);
		}
	);
});
