/**
 * 守卫：业务回归住在**真 UDS** 上（pi-onedev#175 轮 3 立项；轮 6 定稿）。
 *
 * ---------------------------------------------------------------------------
 * 病史与终点
 * ---------------------------------------------------------------------------
 * 轮 1/2 给全部既有业务用例钉了 `PI_ONEDEV_TRANSPORT="direct"`。轮 3 迁回真 UDS 之后，
 * 轮 3/4/5 一直在**加判据**去守"没人再把传输钉回 direct"：
 *   includes("direct") → 大小写走生产谓词 → 等价写法（ElementAccess/assign/defineProperty/
 *   Reflect.set/stubEnv 对象重载/整对象替换）→ Proxy 运行时闸门 + afterEach 结账。
 * reviewer 每轮换一种等价写法就绕过（别名接收者、命名空间自授权、钉了再复原……）。
 * **判据由写法决定，就永远有下一种写法** —— 这是四轮 mutation_probes_passed: false 的根因。
 *
 * 轮 6 不再加判据，而是把被守的机制删掉：`src/client-factory.ts` 不再读
 * PI_ONEDEV_TRANSPORT（工厂恒返回 UDS）。于是本文件只剩三条**不依赖拼写**的判据：
 *
 *  1. **消费者 census**：调用 `.execute(` 的文件必须**真的调用**了装环境的原语
 *     （AST 的 CallExpression，不是"import 过"）；
 *  2. **构造点计数**：业务面上出现 `new DirectOneDevClient(` 就红，且白名单
 *     `EXPLICIT_DIRECT_FILES` 双向对账（多一条 / 少一条都红）。旋钮没了之后，显式构造
 *     是拿到 Direct 的**唯一**途径，所以这条守得住（判据是 AST 节点计数，不是拼写）；
 *  3. **行为**：业务函数经 `makeClient()` 默认 UDS 真的打到假上游
 *     （daemon socket 出现 + 上游收到请求 + 客户端不是 Direct 实例）。
 *
 * 🔴 变异自证（可编译破坏 → 精确红 → 原子还原，日志见证据目录）：
 *   - 删掉某业务文件的 `installBusinessEnv({server})`（保留 import）⇒ 用例 1 点名该文件；
 *   - 在业务文件里加一处 `new DirectOneDevClient(` ⇒ 用例 2 红并点名文件；
 *   - 矩阵 CALLS 每工具 2 条 ⇒ 用例 4 红。
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import type { OneDevClientContract } from "../../src/runtime/contract.js";
import { businessSocketPath, withUdsClient } from "../support/business-runtime-fixture.js";
import { startFakeIssues } from "../support/fake-issues-server.js";
import {
	arrayLiteralElements,
	identifierCallSites,
	methodCallSites,
	newExpressionCounts,
	repoRel,
	stringLiteralMentions,
	tsFilesUnder,
} from "../support/source-census.js";
import {
	BUSINESS_ENV_INSTALLERS,
	DIST_ENTRY_WHITELIST,
	EXPLICIT_DIRECT_FILES,
} from "../support/transport-whitelists.js";

// 🔴 reviewer R3 / W-5：探针与被测链路必须同图。客户端来自 dist（生产加载的那份），
// 业务函数也必须来自 dist —— src 的类型只作编译期引用（运行时不加载第二个模块图）。
const { DirectOneDevClient } = (await import("../../dist/client.js")) as {
	DirectOneDevClient: new (...args: never[]) => object;
};
const { readyIssues } = (await import("../../dist/ready.js")) as typeof import(
	"../../src/ready.js"
);

const ROOT = path.resolve(import.meta.dirname, "../..");
const TEST_DIR = path.join(ROOT, "test");

const testFiles = (): Array<{ rel: string; text: string }> =>
	tsFilesUnder(TEST_DIR).map((file) => ({ rel: repoRel(ROOT, file.rel), text: file.text }));

/**
 * 该文件是否**真的调用了**装业务环境的原语（不是"import 过"）。
 *
 * 🔴 reviewer R4 / P2-1：旧版判的是模块说明符存在性，于是"保留 import、删掉
 * `installBusinessEnv({server})`"可以静默通过 —— 而该文件随后会 loadConfig() 读宿主机
 * `~/.config/pi-onedev/config.json` 并拉起真 daemon 打真 OneDev。判据现在是 AST 的
 * CallExpression（注释/字符串里的同名文本不算调用）。
 */
function hasEnvInstallerCall(file: { text: string }): boolean {
	return identifierCallSites([file], BUSINESS_ENV_INSTALLERS).length > 0;
}

/** 工具消费者 census：**真的调用** obj.execute(…)，却没有装业务运行环境的文件。 */
function executorFilesWithoutEnv(files: Array<{ rel: string; text: string }>): string[] {
	return files
		.filter((file) => methodCallSites([file], "execute").length > 0 && !hasEnvInstallerCall(file))
		.map((file) => file.rel);
}

/** 引用产物入口（dist/index.js）却没有装业务运行环境的文件。 */
function distEntryFilesWithoutEnv(files: Array<{ rel: string; text: string }>): string[] {
	return files
		.filter(
			(file) =>
				stringLiteralMentions([file], "dist/index.js").length > 0 && !hasEnvInstallerCall(file)
		)
		.map((file) => file.rel);
}

describe("guard: 业务回归跑在真 UDS 上（pi-onedev#175 轮 6）", () => {
	it("工具消费者 census：每个 .execute( 调用点都**调用了**环境原语（缺口 0）", () => {
		const files = testFiles();
		const executors = files.filter((file) => methodCallSites([file], "execute").length > 0);
		// 数量地板：业务用例被整体删除/改写成不调工具的形态时，这条也要看见。
		expect(
			executors.length,
			"调用 .execute( 的用例文件数骤降（业务回归被删？）"
		).toBeGreaterThanOrEqual(19);
		expect(
			executorFilesWithoutEnv(files),
			"这些文件调用工具却没装业务环境（loadConfig 会读宿主机配置并拉起真实 daemon）"
		).toEqual([]);

		// 🔴 判据自证（reviewer R4 / M-4 的负控）：import 在、**调用不在** ⇒ 必须点名。
		expect(
			executorFilesWithoutEnv([
				{
					rel: "probe.ts",
					text:
						'import { installBusinessEnv } from "./support/business-runtime-fixture.js";\n' +
						'await tool.execute("id", {});\n',
				},
			]),
			"只有 import、没有调用时判据必须点名（旧判据在这里是绿的）"
		).toEqual(["probe.ts"]);
		// 正控：真的调用了原语 ⇒ 洗白。
		expect(
			executorFilesWithoutEnv([
				{
					rel: "probe.ts",
					text:
						'import { installBusinessEnv } from "./support/business-runtime-fixture.js";\n' +
						'installBusinessEnv({ server: "http://127.0.0.1:1" });\n' +
						'await tool.execute("id", {});\n',
				},
			])
		).toEqual([]);
		// 注释/字符串里的 .execute( 不是调用节点；注释里的 installBusinessEnv( 也不是调用。
		expect(
			executorFilesWithoutEnv([
				{
					rel: "probe.ts",
					text: '// await tool.execute("id", {})\nconst s = "tool.execute(x)";\n',
				},
			])
		).toEqual([]);
		expect(
			executorFilesWithoutEnv([
				{
					rel: "probe.ts",
					text:
						'// installBusinessEnv({ server: "x" }) 只是注释\n' +
						'const s = "installBusinessEnv(x)";\n' +
						'await tool.execute("id", {});\n',
				},
			]),
			"注释/字符串里的 installBusinessEnv( 不是调用 ⇒ 仍须点名（判据在调用节点上）"
		).toEqual(["probe.ts"]);

		// 产物入口引用面：只有点名文件可以不直接装环境，且白名单双向对账（缺一即红）。
		const offenders = distEntryFilesWithoutEnv(files);
		expect(
			offenders.filter((rel) => !(rel in DIST_ENTRY_WHITELIST)),
			"这些文件引用了 dist/index.js 却没装业务环境、也不在白名单"
		).toEqual([]);
		expect(offenders.sort(), "产物入口白名单与实况必须逐条相等").toEqual(
			Object.keys(DIST_ENTRY_WHITELIST).sort()
		);
		for (const [rel, reason] of Object.entries(DIST_ENTRY_WHITELIST)) {
			expect(reason.length, `${rel} 的白名单理由不能为空`).toBeGreaterThan(10);
		}
	});

	it("显式 Direct 构造只出现在点名文件里（按出现次数，不是按文件）", () => {
		const counts = newExpressionCounts(testFiles(), "DirectOneDevClient");
		const unexpected = Object.entries(counts).filter(([rel]) => !(rel in EXPLICIT_DIRECT_FILES));
		expect(
			unexpected,
			"这些文件在业务/注册面上直接构造了 Direct 客户端（应改用 business-runtime-fixture 的真 UDS）"
		).toEqual([]);
		// 白名单双向对账：点名了却不再构造 ⇒ 过期（有人偷偷放宽了判据）；没点名却构造 ⇒ 上面已红。
		expect(Object.keys(counts).sort(), "显式 Direct 构造点清单与白名单必须逐条相等").toEqual(
			Object.keys(EXPLICIT_DIRECT_FILES).sort()
		);
		// 假上游夹具本身必须走真实 UDS 客户端（业务用例的 cli 就是它给的）。
		for (const rel of [
			"test/support/fake-issue-server.ts",
			"test/support/fake-issues-server.ts",
			"test/support/fake-act-server.ts",
			"test/support/fake-links-server.ts",
		]) {
			const file = testFiles().find((f) => f.rel === rel);
			expect(file, `缺少 ${rel}`).toBeDefined();
			expect(file?.text).toContain("startBusinessClient({ server:");
		}

		// 正控：同一文件两处构造 ⇒ 计数 2（R2 的 M-2 正是被"按文件去重"吃掉的）。
		const twice = newExpressionCounts(
			[
				{
					rel: "probe.ts",
					text: "const a = new DirectOneDevClient(x);\nconst b = new DirectOneDevClient(y);\n",
				},
			],
			"DirectOneDevClient"
		);
		expect(twice["probe.ts"]).toBe(2);
		// 负控：注释/字符串里的同名文本不是构造点。
		const noise = newExpressionCounts(
			[
				{
					rel: "probe.ts",
					text: '// new DirectOneDevClient(x) 只是注释\nconst s = "new DirectOneDevClient(y)";\n',
				},
			],
			"DirectOneDevClient"
		);
		expect(noise).toEqual({});
	});

	it(
		"业务函数经 makeClient 默认 UDS 真的打到假上游（socket + 请求 + 非 Direct 实例）",
		{ timeout: 60_000 },
		async () => {
			const srv = await startFakeIssues({
				issues: [
					{ id: 1, number: 1, title: "leaf", state: "Open", projectPath: "demo/proj" },
					{ id: 2, number: 2, title: "other", state: "Closed", projectPath: "demo/proj" },
				],
			});
			try {
				const seen: { client?: OneDevClientContract; checked?: number } = {};
				await withUdsClient({ server: srv.base }, async (cli) => {
					seen.client = cli;
					const ready = await readyIssues(cli, { project: "demo/proj" });
					seen.checked = ready.checked;
				});
				expect(seen.client).toBeDefined();
				expect(seen.client).not.toBeInstanceOf(DirectOneDevClient);
				expect(seen.checked).toBeGreaterThan(0);
				expect(srv.requests.length, "业务调用没有打到假上游").toBeGreaterThan(0);
				expect(businessSocketPath()).toContain("daemon.sock");
			} finally {
				await srv.close();
			}
		}
	);

	it("传输矩阵退化为薄探针：每个工具最多 1 条代表调用", () => {
		const matrix = testFiles().filter((f) => f.rel === "test/tool-transport-matrix.test.ts");
		expect(matrix).toHaveLength(1);
		const calls = arrayLiteralElements(matrix, "CALLS");
		expect(calls, "找不到 CALLS 清单").toHaveLength(1);
		const elements = calls[0]?.elements ?? [];
		const tools = elements.map((e) => /^\[\s*"([^"]+)"/.exec(e)?.[1] ?? "<unparsed>");
		expect(tools.filter((t) => t === "<unparsed>")).toEqual([]);
		const perTool = new Map<string, number>();
		for (const tool of tools) perTool.set(tool, (perTool.get(tool) ?? 0) + 1);
		expect(
			[...perTool.entries()].filter(([, n]) => n > 1),
			"矩阵又变成第二套业务断言（同一工具有多条调用）"
		).toEqual([]);
		expect([...perTool.keys()].sort()).toEqual([
			"onedev_act",
			"onedev_comment",
			"onedev_issue",
			"onedev_ready",
		]);
	});
});
