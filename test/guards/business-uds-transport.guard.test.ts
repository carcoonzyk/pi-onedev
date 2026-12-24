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
 * PI_ONEDEV_TRANSPORT（工厂恒返回 UDS）。
 *
 * 🔴 轮 7：本文件的**构造点静态 census 已删除**（第 5 次拼写逃逸：
 * `P1:direct-construction-census-spelling-escape`）。它现在住在**运行时**：
 * `test/setup.ts` 的 `afterEach` 结算 `src/runtime/direct-construction-census.ts` 的构造计数，
 * 判据 `test/support/direct-construction-judge.ts`，守卫
 * `test/guards/direct-construction.guard.test.ts`。别名 / 命名空间 / 动态 import 都过构造函数，
 * 于是"数构造点"不再需要认识任何拼写。
 *
 * 🔴 轮 8（r7 blocker `P1:daemon-exemption-frame-spoof`）：那条运行时判据的**范围**收窄成
 * 一份显式声明的受管业务清单（`BUSINESS_UDS_FILES`），daemon 会话曾经靠"调用栈路径子串"拿到的
 * 豁免被**整块删除**——清单外的文件（适配器/故障注入/进程内 store 用例）根本不在范围内，
 * 不需要豁免，也就没有身份可冒充。本文件因此多了一条**范围对账**：声明的清单必须与
 * "实际调用装环境原语的 test 文件"逐条相等（两个方向的差集都判红），防止清单腐坏。
 *
 * 本文件只留**行为与接线**判据：
 *
 *  1. **消费者 census**：调用 `.execute(` 的文件必须**真的调用**了装环境的原语
 *     （AST 的 CallExpression，不是"import 过"）；受管业务清单与消费者双向对账；
 *  2. **行为**：业务函数经 `makeClient()` 默认 UDS 真的打到假上游
 *     （daemon socket 出现 + 上游收到请求 + 客户端不是 Direct 实例），且夹具的**正向断言**
 *     （`assertUdsBusinessClient`：必须是 `UdsOneDevClient` + socket 真的存在）对它是通过的；
 *  3. **夹具接线**：四条 `fake-*-server` 必须经 `startBusinessClient({ server: … })` 建客户端
 *     （业务用例的 cli 就是它给的；绕开它就没有真 UDS）；
 *  4. **矩阵薄探针**：每个工具最多 1 条代表调用（不养第二套业务断言）。
 *
 * 🔴 变异自证（可编译破坏 → 精确红 → 原子还原，日志见证据目录）：
 *   - 删掉某业务文件的 `installBusinessEnv({server})`（保留 import）⇒ 用例 1 点名该文件；
 *   - 矩阵 CALLS 每工具 2 条 ⇒ 用例 4 红；
 *   - （构造轴）业务文件构造 Direct ⇒ 现在的红点是 `test/setup.ts` 的 afterEach 结算，
 *     见 `test/guards/direct-construction.guard.test.ts` 的变异自证。
 */
import { existsSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import type { OneDevClientContract } from "../../src/runtime/contract.js";
import {
	assertUdsBusinessClient,
	businessSocketPath,
	startBusinessClient,
	withUdsClient,
} from "../support/business-runtime-fixture.js";
import { startFakeIssues } from "../support/fake-issues-server.js";
import {
	type SourceFileLike,
	arrayLiteralElements,
	calleeCallSites,
	identifierCallSites,
	methodCallSites,
	repoRel,
	stringLiteralMentions,
	tsFilesUnder,
} from "../support/source-census.js";
import {
	BUSINESS_ENV_INDIRECT,
	BUSINESS_ENV_INSTALLERS,
	BUSINESS_UDS_FILES,
	DIST_ENTRY_WHITELIST,
} from "../support/transport-whitelists.js";

// 🔴 reviewer R3 / W-5：探针与被测链路必须同图。客户端来自 dist（生产加载的那份），
// 业务函数也必须来自 dist —— src 的类型只作编译期引用（运行时不加载第二个模块图）。
const { EXPECTED_ONEDEV_TOOLS } = (await import("../../dist/tool-surface.js")) as {
	EXPECTED_ONEDEV_TOOLS: readonly string[];
};
const { DirectOneDevClient } = (await import("../../dist/client.js")) as {
	DirectOneDevClient: new (...args: never[]) => object;
};
const { readyIssues } = (await import("../../dist/ready.js")) as typeof import(
	"../../src/ready.js"
);

const ROOT = path.resolve(import.meta.dirname, "../..");
const TEST_DIR = path.join(ROOT, "test");

// 解析整棵树不便宜（105 个文件 ≈ 数百毫秒），一个用例里要读好几次 ⇒ 记忆化一次。
let cachedTestFiles: Array<{ rel: string; text: string }> | null = null;
const testFiles = (): Array<{ rel: string; text: string }> => {
	if (cachedTestFiles === null) {
		cachedTestFiles = tsFilesUnder(TEST_DIR).map((file) => ({
			rel: repoRel(ROOT, file.rel),
			text: file.text,
		}));
	}
	return cachedTestFiles;
};

/**
 * 该文件是否**真的调用了**装业务环境的原语（不是"import 过"）。
 *
 * 🔴 reviewer R4 / P2-1：旧版判的是模块说明符存在性，于是"保留 import、删掉
 * `installBusinessEnv({server})`"可以静默通过 —— 而该文件随后会 loadConfig() 读宿主机
 * `~/.config/pi-onedev/config.json` 并拉起真 daemon 打真 OneDev。判据现在是 AST 的
 * CallExpression（注释/字符串里的同名文本不算调用）。
 */
function hasEnvInstallerCall(file: SourceFileLike): boolean {
	return identifierCallSites([file], BUSINESS_ENV_INSTALLERS).length > 0;
}

/** 工具消费者 census：**真的调用** obj.execute(…)，却没有装业务运行环境的文件。 */
function executorFilesWithoutEnv(files: readonly SourceFileLike[]): string[] {
	return files
		.filter((file) => methodCallSites([file], "execute").length > 0 && !hasEnvInstallerCall(file))
		.map((file) => file.rel);
}

/**
 * **实际装业务环境**的用例文件（决定受管业务清单 `BUSINESS_UDS_FILES` 的真相）。
 *
 * 三种调用形态都算：同文件裸标识符（`installBusinessEnv(…)`）、成员调用
 * （`fixture.withUdsClient(…)` / 命名空间别名）、以及借四条 `fake-*-server` 启动器间接装
 * （`startFakeIssues(…)` 内部经 `startBusinessClient`）。注释/字符串里的同名文本不是调用节点。
 */
function envInstallingTestFiles(files: Array<{ rel: string; text: string }>): string[] {
	const names = [...BUSINESS_ENV_INSTALLERS, ...BUSINESS_ENV_INDIRECT];
	return [...new Set(calleeCallSites(files, names).map((hit) => hit.rel))]
		.filter((rel) => rel.endsWith(".test.ts"))
		.sort();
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
				// 🔴 正向断言（轮 8）：夹具交付客户端时**自己**就断言了"必须是 UdsOneDevClient
				// 且 socket 真的存在"，这里再对它显式跑一次（幂等），于是这条不变量的判据
				// 不只活在夹具里，也被本守卫读到。
				expect(seen.client).toBeDefined();
				if (seen.client === undefined) throw new Error("unreachable");
				await expect(assertUdsBusinessClient(seen.client)).resolves.toBeUndefined();
				expect(existsSync(businessSocketPath()), "UDS socket 不存在：夹具没真的建连").toBe(true);
				// 🔴 socket 分支也是承重的（r8 / P1-1 副条）：把 socket 路径指到不存在的位置，
				// 断言必须指名拒绝 —— 删掉 existsSync 分支，这条立刻红。
				await expect(
					assertUdsBusinessClient(seen.client, path.join(ROOT, "test/fixtures/no-such-daemon.sock"))
				).rejects.toThrow(/没有真的建过 UDS 连接/);
			} finally {
				await srv.close();
			}
		}
	);

	it("受管业务清单与消费者双向对账：声明的 == 实际装环境的 test 文件", () => {
		const files = testFiles();
		const declared = [...BUSINESS_UDS_FILES].sort();
		const derived = envInstallingTestFiles(files);
		// ① 两个方向的差集都必须为空：少一条 ⇒ 那个业务文件悄悄退出结算范围；
		//    多一条 ⇒ 清单腐坏（文件改名/删了业务断言/根本不用夹具）。
		expect(
			declared.filter((rel) => !derived.includes(rel)),
			"受管清单里有文件不再装业务环境（清单腐坏：它已经不受结算约束了）"
		).toEqual([]);
		expect(
			derived.filter((rel) => !declared.includes(rel)),
			"这些文件装了业务环境却不在受管清单里（= 悄悄退出 Direct 构造结算）"
		).toEqual([]);
		// ② 数量地板 + 每条都是真实存在的 test 文件（防"清单被整体删空"）。
		expect(BUSINESS_UDS_FILES.length).toBeGreaterThanOrEqual(39);
		for (const rel of BUSINESS_UDS_FILES) {
			expect(rel.endsWith(".test.ts"), `${rel} 不是 test 文件`).toBe(true);
			expect(existsSync(path.join(ROOT, rel)), `${rel} 不存在（清单过期）`).toBe(true);
		}

		// ③ 判据自证：注释/字符串不算装环境；只有 import 不算；成员调用算（判据在调用节点上）。
		const probe = (text: string): string[] =>
			envInstallingTestFiles([{ rel: "probe.test.ts", text }]);
		expect(
			probe('// installBusinessEnv({ server: "x" })\nconst s = "startFakeIssues(x)";\n')
		).toEqual([]);
		expect(
			probe('import { installBusinessEnv } from "./support/business-runtime-fixture.js";\n')
		).toEqual([]);
		expect(
			probe(
				'import * as fx from "./support/business-runtime-fixture.js";\nfx.withUdsClient(o, f);\n'
			)
		).toEqual(["probe.test.ts"]);
		expect(probe("await startFakeIssues({ issues: [] });\n")).toEqual(["probe.test.ts"]);
	});

	it(
		"夹具交付即断言：注入非 Uds 客户端 ⇒ 交付前指名拒绝（删掉那条断言本用例即空转）",
		{ timeout: 60_000 },
		async () => {
			// 假对象：只要夹具的"交付前自证"还在，它就必须在 `clients.add` 之前被拦下。
			// 这一条是 reviewer r8 / M-C 的判别用例 —— 删掉 startBusinessClient 里的
			// `await assertUdsBusinessClient(cli)`，本用例立刻变成"夹具把假客户端当业务客户端交付"，
			// `rejects` 断言随之红（日志见 mut-r9-M1-full.log）。
			const fake = { request: async () => ({}) } as unknown as OneDevClientContract;
			await expect(
				startBusinessClient({ server: "http://127.0.0.1:1" }, async () => fake)
			).rejects.toThrow(/不是 UdsOneDevClient/);
		}
	);

	it("四条假上游夹具都经 startBusinessClient 装真 UDS 客户端", () => {
		const files = testFiles();
		for (const rel of [
			"test/support/fake-issue-server.ts",
			"test/support/fake-issues-server.ts",
			"test/support/fake-act-server.ts",
			"test/support/fake-links-server.ts",
		]) {
			const file = files.find((f) => f.rel === rel);
			expect(file, `缺少 ${rel}`).toBeDefined();
			expect(
				file?.text,
				`${rel} 没走 startBusinessClient（业务用例会拿不到真 UDS 客户端）`
			).toContain("startBusinessClient({ server:");
		}
	});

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
		// 名单**不在这里手写第二遍**（pi-onedev#248 评审 B2）：从注册面真相源派生 ——
		// 否则新增叶会被这份手写名单反向锁死在传输探针之外。
		expect([...perTool.keys()].sort()).toEqual([...EXPECTED_ONEDEV_TOOLS].sort());
	});
});
