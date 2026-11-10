/**
 * 守卫：业务回归住在**真 UDS**上，而不是"全局钉 Direct + 另写一套远程矩阵"
 * （pi-onedev#175 轮 3 立项；轮 5 收口 reviewer R4 的 P1-1(b) / P2-1）。
 *
 * ---------------------------------------------------------------------------
 * 病史
 * ---------------------------------------------------------------------------
 * 轮 1/2 给全部既有业务用例钉了 PI_ONEDEV_TRANSPORT="direct"，再用一套"远程路径矩阵"
 * 替代 UDS 业务回归。#165 §4 / 规划 §W5 明确排除这个形态（"不为远程路径复制第二套业务断言"），
 * 轮 3 已迁回真 UDS。此后三轮的阻断全部落在**判据本身**：
 *   - R3/P1-2：includes("direct") 大小写敏感、只认两种写法 ⇒ Object.assign 形态逃逸；
 *   - R4/P1-1(b)：源码取值文本的大小写敏感判据与生产 transportKind()（trim+toLowerCase）
 *     不同源 ⇒ vi.stubEnv("PI_ONEDEV_TRANSPORT","DIRECT") 在功能上是 direct 却算"非 direct"；
 *   - R4/P2-1：消费者 census 判的是**模块说明符存在性** ⇒ 保留 import、删掉
 *     installBusinessEnv({server}) 仍 7/7 绿，而该文件会去读宿主机配置拉真 daemon。
 *
 * 轮 5 的两处换判据（不是再加一种语法分支）：
 *   ① 取值分类**只走生产谓词**（classifyTransportLiteral → transportKind）；
 *   ② 消费者判据改成**同文件内的接线调用**（identifierCallSites 的 CallExpression）。
 * 运行时那一层（任何接收者/任何时机的写入记账）在 transport-pin-gate 守卫 + test/setup.ts。
 *
 * 🔴 变异自证（可编译破坏 → 精确红 → 原子还原，日志见证据目录）：
 *   - test/setup.ts 加回 process.env.PI_ONEDEV_TRANSPORT = "direct" ⇒ 用例 1 红；
 *   - test/claim.test.ts 加一处 new DirectOneDevClient( ⇒ 用例 4 红并点名文件；
 *   - 矩阵 CALLS 每工具 2 条 ⇒ 用例 7 红；
 *   - 业务文件加 vi.stubEnv("PI_ONEDEV_TRANSPORT","DIRECT") ⇒ 用例 5 红（生产谓词认大小写）；
 *   - 保留 import、删掉 installBusinessEnv(...) ⇒ 用例 3 点名该文件（接线调用判据）。
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import type { OneDevClientContract } from "../../src/runtime/contract.js";
import { businessSocketPath, withUdsClient } from "../support/business-runtime-fixture.js";
import { startFakeIssues } from "../support/fake-issues-server.js";
import {
	arrayLiteralElements,
	envKeySites,
	identifierCallSites,
	methodCallSites,
	newExpressionCounts,
	repoRel,
	stringLiteralMentions,
	tsFilesUnder,
} from "../support/source-census.js";
import { classifyTransportLiteral } from "../support/transport-pin-gate.js";
import {
	BUSINESS_ENV_INSTALLERS,
	DIST_ENTRY_WHITELIST,
	EXPLICIT_DIRECT_FILES,
	EXPLICIT_DIRECT_SWITCH_FILES,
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
const SETUP = path.join(TEST_DIR, "setup.ts");

const testFiles = (): Array<{ rel: string; text: string }> =>
	tsFilesUnder(TEST_DIR).map((file) => ({ rel: repoRel(ROOT, file.rel), text: file.text }));

/**
 * 该文件是否**真的调用了**装业务环境的原语（不是"import 过"）。
 *
 * 🔴 reviewer R4 / P2-1：旧版 importsBusinessEnv 判的是模块说明符存在性，于是
 * "保留 import、删掉 installBusinessEnv({server})" 可以静默通过 —— 而该文件随后会
 * loadConfig() 读宿主机 ~/.config/pi-onedev/config.json 并拉起真 daemon 打真 OneDev。
 * 判据现在是 AST 的 CallExpression（注释/字符串里的同名文本不算调用）。
 */
function hasEnvInstallerCall(file: { text: string }): boolean {
	return identifierCallSites([file], BUSINESS_ENV_INSTALLERS).length > 0;
}

/**
 * 工具消费者 census：**真的调用** obj.execute(…)，却没有装业务运行环境的文件。
 *
 * 为什么这条判据必要（reviewer R3 / P2-1）：漏装环境时 loadConfig() 会读宿主机
 * 配置并拉起真实 daemon 打真实 OneDev —— 既不红也不是"零 daemon"，等于把测试挂到生产上。
 */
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

describe("guard: 业务回归跑在真 UDS 上（pi-onedev#175 轮 5）", () => {
	it("test/setup.ts 不再有全局传输 pin（默认恢复生产 UDS）", () => {
		const setup = testFiles().filter((f) => f.rel === "test/setup.ts");
		expect(setup, "找不到 test/setup.ts").toHaveLength(1);
		const pins = envKeySites(setup, "PI_ONEDEV_TRANSPORT");
		expect(
			pins.map((p) => `${p.rel}:${String(p.line)} = ${p.value}`),
			"test/setup.ts 又给全局钉了传输（业务用例会绕开生产默认 UDS）"
		).toEqual([]);
		// 正控：同一判据在同一份文件上确实能看见赋值（否则"空集"可能只是判据坏了）。
		expect(
			envKeySites(
				[{ rel: SETUP, text: 'process.env.PI_ONEDEV_TRANSPORT = "direct";' }],
				"PI_ONEDEV_TRANSPORT"
			)
		).toHaveLength(1);
	});

	it("pin 的等价写法一并计入（ElementAccess / Object.assign / defineProperty / Reflect.set / stubEnv 对象重载）", () => {
		// 🔴 reviewer R3 / P1-2：判据不能由写法决定（这一层是静态清点；运行时那一层在
		// setup.ts 的 beforeEach/afterEach + transport-pin-gate 守卫上，与写法无关）。
		const probes: Array<[string, string]> = [
			["element-access", 'process.env["PI_ONEDEV_TRANSPORT"] = "direct";'],
			["object-assign", 'Object.assign(process.env, { PI_ONEDEV_TRANSPORT: "direct" });'],
			[
				"define-property",
				'Object.defineProperty(process.env, "PI_ONEDEV_TRANSPORT", { value: "direct" });',
			],
			["reflect-set", 'Reflect.set(process.env, "PI_ONEDEV_TRANSPORT", "direct");'],
			["stub-env-object", 'vi.stubEnv({ PI_ONEDEV_TRANSPORT: "direct" });'],
			["whole-env", 'process.env = { ...process.env, PI_ONEDEV_TRANSPORT: "direct" };'],
		];
		for (const [label, text] of probes) {
			const hits = envKeySites([{ rel: `probe-${label}.ts`, text }], "PI_ONEDEV_TRANSPORT");
			expect(
				hits.map((h) => h.value),
				`${label} 写法逃出了 census（该 pin 会被静默当成默认 UDS）`
			).toHaveLength(1);
		}
		// 负控：目标不是 process.env / 不是这个键 / 只是注释或字符串 ⇒ 一律不计。
		const negatives = [
			'Object.assign(otherEnv, { PI_ONEDEV_TRANSPORT: "direct" });',
			'process.env["PI_ONEDEV_CONFIG_FILE"] = "/x";',
			'// Object.assign(process.env, { PI_ONEDEV_TRANSPORT: "direct" });',
			'const s = "Object.assign(process.env, { PI_ONEDEV_TRANSPORT: X })";',
		];
		for (const text of negatives) {
			expect(envKeySites([{ rel: "probe-neg.ts", text }], "PI_ONEDEV_TRANSPORT")).toEqual([]);
		}
	});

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

	it("显式 direct 开关只在差分/守卫文件里，且取值**按生产谓词**判定（DIRECT 也算 direct）", () => {
		const sites = testFiles()
			.filter((f) => f.rel !== "test/setup.ts")
			.flatMap((f) =>
				envKeySites([f], "PI_ONEDEV_TRANSPORT").map((hit) => ({ ...hit, rel: f.rel }))
			);
		// 🔴 reviewer R4 / P1-1(b)：判据不得由取值拼写决定 —— 结论来自生产 transportKind()。
		// 非字面量表达式（如差分探针的 transport === "direct" ? ... : ...）归 "unproven"，
		// 同样必须落在白名单里才能出现（"不知道"不能当成"不是 direct"）。
		const pins = sites.filter((s) => classifyTransportLiteral(s.value) !== "uds");
		const unexpected = pins.filter((s) => !(s.rel in EXPLICIT_DIRECT_SWITCH_FILES));
		expect(
			unexpected.map((s) => `${s.rel}:${String(s.line)} = ${s.value}`),
			"这些文件在业务/注册面上显式切到了 Direct（或写了无法静态求证的取值）"
		).toEqual([]);

		// 🔴 正控（reviewer R4 / M-5）：生产语义上就是 direct 的取值必须被算成 direct。
		expect(classifyTransportLiteral('"DIRECT"'), '"DIRECT" 必须按生产谓词算 direct').toBe("direct");
		expect(classifyTransportLiteral('"Direct"')).toBe("direct");
		expect(classifyTransportLiteral('""')).toBe("uds");
		expect(classifyTransportLiteral('"dial-up"')).toBe("invalid");

		// 业务夹具只能是"空字符串 = 生产默认"，它不得成为第二个 direct 开关。
		const fixture = sites.filter((s) => s.rel === "test/support/business-runtime-fixture.ts");
		expect(fixture.map((s) => s.value)).toEqual(['""']);
		expect(fixture.map((s) => classifyTransportLiteral(s.value))).toEqual(["uds"]);

		// 白名单本身不得过期（点名了却不再需要 ⇒ 说明有人偷偷放宽了判据）。
		for (const rel of Object.keys(EXPLICIT_DIRECT_SWITCH_FILES)) {
			expect(
				pins.some((s) => s.rel === rel),
				`${rel} 已无 direct 开关，白名单过期`
			).toBe(true);
		}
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
