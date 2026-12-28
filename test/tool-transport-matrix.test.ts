/**
 * 传输**薄探针**：四个工具经 `makeClient()`（恒 UDS）各跑一条代表调用（pi-onedev#175 轮 3；
 * 地图 #163 / 决议 #165 §4）。
 *
 * ---------------------------------------------------------------------------
 * 为什么只剩四条调用（轮 2 的 10 条矩阵已被地图裁决否决）
 * ---------------------------------------------------------------------------
 * 轮 2 把这里扩成"四工具多动作 + 错误信封"的 10 条矩阵，并让全部既有业务用例继续钉 Direct；
 * 地图裁决（pi-onedev#175 comment 9263）判为**第二套业务断言**：既有业务回归必须自己跑在
 * 真 UDS 上（`test/support/business-runtime-fixture.ts`）。故每个工具保留**一条**代表调用。
 *
 * ---------------------------------------------------------------------------
 * 轮 6：Direct 基线从"工具层经 env 切换"下移到"客户端层显式构造"
 * ---------------------------------------------------------------------------
 * 轮 3–5 这里靠 `PI_ONEDEV_TRANSPORT=direct` 让**工厂**返回 Direct，再逐字段比较工具返回
 * 与上游请求序列。轮 6 把那个 env 开关从 `src/client-factory.ts` 删掉了（它正是四轮 census
 * 逃逸的根源），于是"工具跑在 Direct 上"这条基线**在语义上不可达**——工具的执行体里没有
 * 第二个传输入口，它只会拿到 UDS 客户端。
 *
 * 因此本文件现在的判据是：
 *   1. `makeClient()` 恒返回 `UdsOneDevClient`；Direct 只能**显式构造**
 *      （`new DirectOneDevClient(...)`，差分/适配器/故障注入的路径仍然存在且可用）；
 *   2. 每条工具调用的返回是**可解析载荷**（不是错误信封），且该次调用**真的产生了上游请求**
 *      ——判据不是"文本非空"，而是传输真的被走过（daemon socket + 请求增量）。
 *
 * Direct ↔ UDS 的**逐字段同构**差分没有被削弱：它住在 `test/uds-isomorphism.test.ts`
 * （同一个业务函数、两个实现、逐条对比），那里本来就必须同时持有两个传输实现；把差分放在
 * 客户端层而不是工具层，才是它该在的位置（工具层只是业务函数的包装）。
 *
 * 错误信封、取消、零-op 预检、Codemode 行为都在**自己的守卫**里（transport-defaults /
 * tool-cancellation / business-uds-transport），不在这里复制。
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

/** 每个工具**一条**代表调用（只读：不会互相污染夹具状态）。 */
const CALLS: Array<[string, Record<string, unknown>]> = [
	// include:["links"] ⇒ 这一条同时覆盖 `GET /issues/{id}` 与 `GET /issues/{id}/links`（读 + 边两类端点）。
	["onedev_issue", { action: "get", ref: "demo/proj#1", include: ["links"] }],
	["onedev_comment", { action: "list", ref: "demo/proj#2" }],
	["onedev_frontier", { project: "demo/proj" }],
	["onedev_pull", { limit: 1 }],
	["onedev_build", { limit: 1 }],
	// 读 /~api/projects（夹具支持）；audit / worklog / iterations 的业务判据在自己的用例里，
	// 矩阵是**薄探针**：每工具 1 条，只证"走 UDS + 回可解析载荷"。
	["onedev_plan", { action: "projects", limit: 1 }],
	// 只读自省调用（GET /users/me）：矩阵每工具**最多 1 条**，`business-uds-transport` 守卫钉住。
	["onedev_meta", { action: "context", contextAction: "whoami" }],
	// 本仓内一个真实可读文件：附件探针只验传输链路，字节级判据在 act-attachment-audit.test.ts。
	["onedev_attach", { ref: "demo/proj#2", attachmentPath: "package.json" }],
	// 第 9 叶：dry-run 默认只读（零写）；夹具只需 GET /issues、/comments、/fields、/links 与 /projects。
	["onedev_migrate", { refs: "demo/proj#1", targetProject: "demo/proj" }],
	// 第 10 叶：dry-run 默认只读（零写）；夹具 GET /projects/{id}/setting 返回 branchProtections。
	["onedev_settings", { project: "demo/proj", branch: "main", jobNames: ["build"] }],
];

interface World {
	sandbox: Sandbox;
	fake: FakeIssueServer;
}

const worlds: World[] = [];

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

/** 把进程环境指向某个世界（工厂的唯一输入就是 config + daemon 路径）。 */
function pointEnvAt(world: World): void {
	vi.stubEnv("PI_ONEDEV_CONFIG_FILE", world.sandbox.configPath);
	vi.stubEnv("PI_ONEDEV_SOCKET_PATH", world.sandbox.socketPath);
	vi.stubEnv("PI_ONEDEV_TOKEN", "");
}

interface CallResult {
	name: string;
	text: string;
	/** 该次工具调用产生的上游请求（method + path），逐次重置后采集。 */
	requests: string[];
}

/** 逐条调用注册面上的工具，并记录**这一次**调用真的打了哪些上游请求。 */
async function runCalls(world: World): Promise<CallResult[]> {
	const executors = await collectToolExecutors(ENTRY);
	const out: CallResult[] = [];
	for (const [index, [name, params]] of CALLS.entries()) {
		const runTool = executors.get(name);
		if (runTool === undefined) throw new Error(`注册面缺少工具 ${name}`);
		world.fake.reset();
		const result = await runTool(`matrix-${String(index)}`, params);
		out.push({
			name,
			text: result.content[0]?.text ?? "",
			requests: world.fake.requests.map((r) => `${r.method} ${r.path}`),
		});
	}
	return out;
}

describe("传输探针：四工具经真 UDS 各跑一条代表调用（pi-onedev#175）", () => {
	it("makeClient() 恒返回 UdsOneDevClient（真 daemon）", { timeout: 40_000 }, async () => {
		const world = await startWorld("w5-matrix-uds-");
		pointEnvAt(world);
		const udsClient = await makeClient(undefined);
		try {
			expect(udsClient).toBeInstanceOf(UdsOneDevClient);
			expect(udsClient).not.toBeInstanceOf(DirectOneDevClient);
			await udsClient.get("/issues", { offset: 0, count: 1, query: '"Project" is "demo/proj"' });
			expect(socketExists(world.sandbox), "UDS 客户端没有真的建连").toBe(true);
		} finally {
			(udsClient as unknown as { close(): void }).close();
		}
		// 显式构造（`new DirectOneDevClient(...)`）的路径由 14 个差分/适配器文件覆盖
		// （test/ 侧的运行时构造结算守卫）；这里只钉工厂的唯一产出。
	});

	it(
		"每个工具一条代表调用：返回可解析载荷，且每条调用都真的产生了上游请求",
		{
			timeout: 60_000,
		},
		async () => {
			const world = await startWorld("w5-matrix-");
			pointEnvAt(world);
			const results = await runCalls(world);

			expect(results.map((r) => r.name)).toEqual(CALLS.map(([name]) => name));
			for (const result of results) {
				// 判据一：返回的是载荷，不是错误信封（错误信封也是合法 JSON，所以单独断言）。
				expect(result.text.length, `${result.name} 返回空文本`).toBeGreaterThan(0);
				expect(
					() => JSON.parse(result.text) as unknown,
					`${result.name} 返回的不是 JSON`
				).not.toThrow();
				expect(result.text).not.toContain('"status": "error"');
				// 判据二：这次调用**真的走了传输**（不是夹具里现成的字符串）。
				expect(
					result.requests.length,
					`${result.name} 没有产生任何上游请求 —— 它没有走 UDS/daemon 链路`
				).toBeGreaterThan(0);
			}

			// 传输归属：UDS 侧真的经过 daemon socket；四条调用覆盖了读/边两类端点。
			expect(socketExists(world.sandbox)).toBe(true);
			const all = results.flatMap((r) => r.requests);
			expect(all.some((line) => line.includes("/~api/issues"))).toBe(true);
			expect(all.some((line) => line.includes("/links"))).toBe(true);
		}
	);
});
