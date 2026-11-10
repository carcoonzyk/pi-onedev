/**
 * 守卫：业务回归住在**真 UDS**上，而不是"全局钉 Direct + 另写一套远程矩阵"
 * （pi-onedev#175 轮 3；决议 #165 §4、规划 §W5、地图裁决 comment 9263）。
 *
 * ---------------------------------------------------------------------------
 * 病史（reviewer R1/R2 的 P1-2，连续两轮阻断）
 * ---------------------------------------------------------------------------
 * 轮 1/2 给全部既有业务用例钉了 `PI_ONEDEV_TRANSPORT="direct"`，再用一套最多 10 次调用的
 * 「远程路径矩阵」替代 UDS 业务回归。两条已批准文本（#165 §4 / 规划 §W5）明确排除这个形态：
 * 「现有业务测试注入真实 UDS 客户端与测试 daemon 复用，**不为远程路径复制第二套业务断言**」。
 * 轮 3 的施工动作因此是：删掉全局 pin（默认恢复生产 UDS）→ 业务用例换真 UDS 客户端 →
 * 矩阵退回每工具一个代表调用。
 *
 * 本守卫钉住"那个状态没有悄悄退回去"：
 *  1. **没有全局传输 pin**：`test/setup.ts` 不得赋值 / stub `PI_ONEDEV_TRANSPORT`
 *     （它只负责 per-test 环境复位与 runtime 收尾）。
 *  2. **显式 Direct 只许在点名文件里**：census 是 AST 结构判据（不是文本 grep）——
 *     同文件第二处构造点会被计数看见，注释/字符串里写的名字不会被计入。
 *  3. **直连旁路只允许"显式开关 + 传输适配器/差分守卫"**：任何测试文件把
 *     `PI_ONEDEV_TRANSPORT` 设成 `"direct"` 都必须在白名单里，且白名单逐条写理由。
 *  4. **业务链路真的走 UDS**：夹具起真 daemon + 假上游，业务函数（ready 查询）返回后
 *     断言 socket 存在、上游真的收到请求、客户端不是 DirectOneDevClient。
 *  5. **矩阵是薄探针**：`test/tool-transport-matrix.test.ts` 的 `CALLS` 每个工具最多 1 条
 *     （旧形态的 10 条矩阵是把"业务断言"复制到远程路径，正是决议排除的形态）。
 *
 * 🔴 变异自证（可编译破坏 → 精确红 → 原子还原，日志见证据目录）：
 *   - 把 `test/setup.ts` 加回 `process.env.PI_ONEDEV_TRANSPORT = "direct"` ⇒ 用例 1 红；
 *   - 在 `test/claim.test.ts` 里加回一处 `new DirectOneDevClient(` ⇒ 用例 2 红并点名文件；
 *   - 把矩阵 `CALLS` 扩到每工具 2 条 ⇒ 用例 5 红。
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import type { OneDevClientContract } from "../../src/runtime/contract.js";
import { businessSocketPath, withUdsClient } from "../support/business-runtime-fixture.js";
import { startFakeIssues } from "../support/fake-issues-server.js";
import { moduleSpecifiers } from "../support/module-specifiers.js";
import {
	arrayLiteralElements,
	envKeySites,
	methodCallSites,
	newExpressionCounts,
	repoRel,
	stringLiteralMentions,
	tsFilesUnder,
} from "../support/source-census.js";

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

/**
 * 允许**显式**构造 DirectOneDevClient 的文件（传输适配器 / 差分 / 病因探针）。
 *
 * 判据不是"这个文件看起来像什么"，而是"它的断言对象是不是传输实现本身"：
 * 业务语义、工具注册面、Codemode 一律**不得**出现在这里（reviewer R1/R2 的阻断点）。
 */
const EXPLICIT_DIRECT_FILES: Record<string, string> = {
	"test/body-encoding.test.ts": "fetch 桩上的 wire 编码（正文逐字上线）",
	"test/wire-hygiene.test.ts": "fetch 桩上的 WIRE_HYGIENE 拦截面",
	"test/runtime-contract.test.ts": "Direct 实现满足统一契约 / 计量形状",
	"test/runtime-failure.test.ts": "Direct 传输的病因分类（真关端口/真 401）",
	"test/runtime-metrics.test.ts": "Direct 计量：凭证/请求/建连三本账",
	"test/ready-query.test.ts":
		"仅 wire 编码：fetch 桩上对 URLSearchParams 逐字断言（零网络、零上游）；业务行为已由 ready.test.ts 经真 UDS 夹具覆盖",
	"test/session-generation.test.ts": "daemon 测试里的 Direct 对照探针（代际账目比对）",
	"test/session-me-redaction.test.ts": "Direct.mask() 的脱敏语义",
	"test/uds-isomorphism.test.ts": "Direct ↔ UDS 同构差分（必须同时持有两个实现）",
	"test/guards/cancellation-fetch.guard.test.ts": "Direct fetch 层的取消底线",
	"test/guards/config-cause.guard.test.ts": "Direct 构造期的 CONFIG_INVALID 病因",
	"test/guards/foolproof-cause.guard.test.ts": "withFoolproof 的病因传播（真网络条件）",
	"test/guards/paging-signal.guard.test.ts": "分页取消在 Direct/UDS 两条传输上的落脚点",
	"test/guards/pagination-live.guard.test.ts":
		"活体分页互证（PI_ONEDEV_LIVE=1 才跑；对本机真实 OneDev 用产物客户端）",
};

/** 允许把 `PI_ONEDEV_TRANSPORT` 显式设成 `direct` 的文件（差分/默认值守卫）。 */
const EXPLICIT_DIRECT_SWITCH_FILES: Record<string, string> = {
	"test/tool-transport-matrix.test.ts": "Direct/UDS 薄差分探针（显式切换，非业务回归）",
	"test/guards/transport-defaults.guard.test.ts": "默认值与显式回退开关的守卫本体",
};

/**
 * 能提供"业务运行环境"（真 UDS + 假上游 + 临时 0600 配置）的测试支持模块。
 * 四条 `fake-*-server` 都把 `cli` 交给 `startBusinessClient({ server })`，所以
 * 导入了它们的用例文件同样算"已装环境"。
 */
const BUSINESS_ENV_MODULES = [
	"business-runtime-fixture",
	"fake-issue-server",
	"fake-issues-server",
	"fake-act-server",
	"fake-links-server",
];

/**
 * 引用 `dist/index.js` 但**不需要**业务运行环境的文件（逐条理由）。
 *
 * 判据：这些文件的断言对象不是"工具的业务行为"——要么只读注册面/构建产物，
 * 要么自己显式控制传输（取消/默认值守卫），要么根本没执行工具。
 * 业务模块、四工具注册面、Codemode 一律不得出现在这里（决议 #165 §4）。
 */
const DIST_ENTRY_WHITELIST: Record<string, string> = {
	"test/guards/golden-generator.guard.test.ts":
		"只跑 gen:golden 生成器自检（读注册面快照），不执行工具",
	"test/guards/pagination-decoupling.guard.test.ts":
		"只读产物路径做静态 census（分页单一真相源），不执行工具",
	"test/guards/tool-cancellation.guard.test.ts":
		"取消守卫：自建 sandbox + 假上游，必须逐用例显式控制传输",
	"test/guards/tool-surface-golden.guard.test.ts": "注册面快照（schema / 实现体指纹），只读不执行",
	"test/guards/transport-defaults.guard.test.ts":
		"传输默认值 / 零-op 守卫：自建一碰就炸的 sandbox 与假 vault",
	"test/smoke.test.ts": "导出面冒烟：只 import 产物模块，不注册也不执行工具",
};

const testFiles = (): Array<{ rel: string; text: string }> =>
	tsFilesUnder(TEST_DIR).map((file) => ({ rel: repoRel(ROOT, file.rel), text: file.text }));

/** 该文件是否导入了能装业务运行环境的支持模块（含四条假上游夹具）。 */
function importsBusinessEnv(file: { text: string }): boolean {
	return [...moduleSpecifiers(file.text)].some((specifier) =>
		BUSINESS_ENV_MODULES.some((mod) => specifier.includes(mod))
	);
}

/**
 * 工具消费者 census：**真的调用** `obj.execute(…)` 却没有装业务运行环境的文件。
 *
 * 为什么这条判据必要（reviewer R3 / P2-1）：漏装环境时 `loadConfig()` 会读宿主机
 * `~/.config/pi-onedev/config.json` 并拉起真实 daemon 打真实 OneDev —— 既不红也不是
 * "零 daemon"，等于把测试挂到生产上。调用点用 AST（注释/字符串里的 `.execute(` 不算）。
 */
function executorFilesWithoutEnv(files: Array<{ rel: string; text: string }>): string[] {
	return files
		.filter((file) => methodCallSites([file], "execute").length > 0 && !importsBusinessEnv(file))
		.map((file) => file.rel);
}

/** 引用产物入口（`dist/index.js`）却没有装业务运行环境的文件。 */
function distEntryFilesWithoutEnv(files: Array<{ rel: string; text: string }>): string[] {
	return files
		.filter(
			(file) =>
				stringLiteralMentions([file], "dist/index.js").length > 0 && !importsBusinessEnv(file)
		)
		.map((file) => file.rel);
}

describe("guard: 业务回归跑在真 UDS 上（pi-onedev#175 轮 3）", () => {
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
		// 🔴 reviewer R3 / P1-2：旧判据只认 `process.env.X =` 与 `vi.stubEnv("X", v)`。
		// `Object.assign(process.env, {…})` 这类**等价写法**在 setup.ts 里重钉 direct 时，
		// 5 条守卫全绿、业务用例静默退回 Direct —— census 的鉴别力不能由写法决定。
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
				`${label} 写法逃出了 census（该 pin 会被静默当成"默认 UDS"）`
			).toHaveLength(1);
		}
		// 负控：目标不是 process.env / 不是这个键 / 只是注释或字符串 ⇒ 一律不计。
		const negatives = [
			'Object.assign(otherEnv, { PI_ONEDEV_TRANSPORT: "direct" });',
			'process.env["PI_ONEDEV_CONFIG_FILE"] = "/x";',
			'// Object.assign(process.env, { PI_ONEDEV_TRANSPORT: "direct" });',
			'const s = "Object.assign(process.env, { PI_ONEDEV_TRANSPORT: \\"direct\\" })";',
		];
		for (const text of negatives) {
			expect(envKeySites([{ rel: "probe-neg.ts", text }], "PI_ONEDEV_TRANSPORT")).toEqual([]);
		}
	});

	it("工具消费者 census：每个 .execute( 调用点都接了业务运行环境（缺口 0）", () => {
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

		// 判据自证：同一实现下，未接夹具的探针必须被点名，接了就必须洗白。
		expect(
			executorFilesWithoutEnv([{ rel: "probe.ts", text: 'await tool.execute("id", {});' }])
		).toEqual(["probe.ts"]);
		expect(
			executorFilesWithoutEnv([
				{
					rel: "probe.ts",
					text: 'import { startBusinessClient } from "./support/business-runtime-fixture.js";\nawait tool.execute("id", {});',
				},
			])
		).toEqual([]);
		// 注释/字符串里的 `.execute(` 不是调用节点 ⇒ 不该被点名（文本判据会在这里假红）。
		expect(
			executorFilesWithoutEnv([
				{
					rel: "probe.ts",
					text: '// await tool.execute("id", {})\nconst s = "tool.execute(x)";',
				},
			])
		).toEqual([]);

		// 产物入口引用面：只有点名文件可以不装业务环境，且白名单双向对账（缺一即红）。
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

	it("显式 direct 开关只在差分/守卫文件里（且取值真的是 direct）", () => {
		const sites = testFiles()
			.filter((f) => f.rel !== "test/setup.ts")
			.flatMap((f) =>
				envKeySites([f], "PI_ONEDEV_TRANSPORT").map((hit) => ({ ...hit, rel: f.rel }))
			);
		const direct = sites.filter((s) => s.value.includes("direct"));
		const unexpected = direct.filter((s) => !(s.rel in EXPLICIT_DIRECT_SWITCH_FILES));
		expect(
			unexpected.map((s) => `${s.rel}:${String(s.line)}`),
			"这些文件在业务/注册面上显式切到了 Direct"
		).toEqual([]);
		// 业务夹具只能是"空字符串 = 生产默认"，它不得成为第二个 direct 开关。
		const fixture = sites.filter((s) => s.rel === "test/support/business-runtime-fixture.ts");
		expect(fixture.map((s) => s.value)).toEqual(['""']);

		// 白名单本身不得过期（点名了却不再需要 ⇒ 说明有人偷偷放宽了判据）。
		for (const rel of Object.keys(EXPLICIT_DIRECT_SWITCH_FILES)) {
			expect(
				direct.some((s) => s.rel === rel),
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
