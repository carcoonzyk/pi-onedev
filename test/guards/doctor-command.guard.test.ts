/**
 * 守卫：`/onedev-doctor` 的注册面与命令行为（pi-onedev#176）。
 *
 * 三条不变量：
 *  1. **不新增第五个 Agent 工具**：真实 `dist/index.js` 注册后，工具仍是名单里的四个
 *     （多一个 `onedev_doctor` 之类会被下面的差异断言抓到），命令恰好一个；
 *  2. **注册面自证是承重的**：`surfaceItems` 必须对"第五个 onedev_* 工具"与"少了工具"
 *     都判 FAIL 并点名，否则 doctor 的"四工具已注册"只是装饰；
 *  3. **命令层只渲染同源报告**：`--json` 通知的内容可 JSON.parse 且 items 与报告对象逐项
 *     相等；`--help` 与未知参数都不触发体检（未知参数以 error 级通知点名）。
 *
 * 本文件通过 `dist/index.js` 触达真实注册面（与 Pi 加载的是同一份产物），故在
 * `DIST_ENTRY_WHITELIST` 里登记：它不执行任何业务工具，也不装业务环境。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const mod = (await import("../../dist/index.js")) as { default: (api: unknown) => void };
const { EXPECTED_ONEDEV_TOOLS } = (await import("../../dist/tool-surface.js")) as {
	EXPECTED_ONEDEV_TOOLS: readonly string[];
};
const { DOCTOR_COMMAND_NAME, registerDoctorCommand } = (await import(
	"../../dist/doctor/command.js"
)) as {
	DOCTOR_COMMAND_NAME: string;
	registerDoctorCommand: (
		api: unknown,
		deps?: {
			run?: (invocation: { mode: string; account?: string; json: boolean }) => Promise<Report>;
			jsonExit?: {
				stdoutIsTTY?: boolean;
				writeStdout?: (text: string) => void;
				writeStderr?: (text: string) => void;
			};
		}
	) => void;
};
const { surfaceItems } = (await import("../../dist/doctor/layers/setup.js")) as {
	surfaceItems: (facts: {
		version: string;
		modulePath: string;
		toolNames: readonly string[] | null;
	}) => Array<{ id: string; status: string; detail: string; hint: string }>;
};

interface Report {
	generatedAt: string;
	account: string;
	server: string;
	configPath: string;
	daemonStartedByDoctor: boolean;
	items: Array<{ id: string; status: string; detail: string; hint: string }>;
	notes: string[];
	summary: {
		verdict: "HEALTHY" | "DEGRADED" | "UNHEALTHY";
		total: number;
		pass: number;
		warn: number;
		fail: number;
		notRun: number;
	};
}

interface Captured {
	commands: Array<{
		name: string;
		options: { description?: string; handler: (...a: never[]) => unknown };
	}>;
	tools: Array<{ name: string }>;
}

function collect(): { api: unknown; captured: Captured } {
	const captured: Captured = { commands: [], tools: [] };
	const api = {
		on: () => undefined,
		registerTool: (def: { name: string }) => void captured.tools.push({ name: def.name }),
		registerCommand: (name: string, options: Captured["commands"][number]["options"]) =>
			void captured.commands.push({ name, options }),
		getAllTools: () => captured.tools.map((tool) => ({ name: tool.name })),
	};
	return { api, captured };
}

function sampleReport(verdict: Report["summary"]["verdict"] = "HEALTHY"): Report {
	const items = [
		{ id: "extension.surface", status: "PASS", detail: "pi-onedev 0.1.0", hint: "" },
		{ id: "upstream.me", status: "PASS", detail: "HTTP 200", hint: "" },
	];
	return {
		generatedAt: "2026-11-11T00:00:00.000Z",
		account: "work",
		server: "https://www.onedev.test",
		configPath: "/mnt/tmp/pi-onedev-w6-evidence/config.json",
		daemonStartedByDoctor: false,
		items,
		notes: ["note"],
		summary: {
			verdict,
			total: items.length,
			pass: items.length,
			warn: 0,
			fail: 0,
			notRun: 0,
		},
	};
}

interface Notify {
	message: string;
	type: string | undefined;
}

/**
 * 注入一个宿主 ctx。
 *
 * `hasUI: false` = print/json 模式的真实形态（宿主注入 `noOpUIContext`，`notify` 是空操作，
 * docs/extensions.md「JSON and print modes have no UI」）。本文件用它断言"无 UI 时的通告
 * 必须落到 stderr"——否则 `--help` / 未知参数在 `pi -p` 下 stdout/stderr 双空。
 */
interface HostCtx {
	ui: { notify(message: string, type?: string): void };
	hasUI?: boolean;
	mode?: string;
}

function ctxOf(overrides: { hasUI?: boolean; mode?: string } = {}): {
	ctx: HostCtx;
	notices: Notify[];
} {
	const notices: Notify[] = [];
	const ctx: HostCtx = {
		ui: { notify: (message: string, type?: string) => void notices.push({ message, type }) },
	};
	if (overrides.hasUI !== undefined) ctx.hasUI = overrides.hasUI;
	if (overrides.mode !== undefined) ctx.mode = overrides.mode;
	return { ctx, notices };
}

describe("guard: /onedev-doctor 的注册面与命令行为（pi-onedev#176）", () => {
	it("🔴 真实注册面：四个工具 + 恰好一个 onedev-doctor 命令，且没有第五个 Agent 工具", () => {
		const { api, captured } = collect();
		mod.default(api);
		expect(captured.tools.map((t) => t.name).sort()).toEqual([...EXPECTED_ONEDEV_TOOLS].sort());
		expect(captured.commands.map((c) => c.name)).toEqual([DOCTOR_COMMAND_NAME]);
		expect(DOCTOR_COMMAND_NAME).toBe("onedev-doctor");
		// 命令不是工具：任何 onedev_* 名字里都不该出现 doctor。
		expect(captured.tools.some((t) => t.name.includes("doctor"))).toBe(false);
		const description = captured.commands[0]?.options.description ?? "";
		expect(description.length).toBeGreaterThan(10);
		expect(typeof captured.commands[0]?.options.handler).toBe("function");
	});

	it("🔴 surfaceItems：8 个工具 PASS；多一个 onedev_* 工具或少了工具必须 FAIL 并点名", () => {
		const ok = surfaceItems({
			version: "0.1.0",
			modulePath: "/dist/index.js",
			toolNames: [...EXPECTED_ONEDEV_TOOLS, "other_extension_tool"],
		});
		expect(ok.map((i) => i.id)).toEqual(["extension.surface", "extension.tools"]);
		expect(ok[1]?.status).toBe("PASS");
		// 宿主里其它扩展的工具不算"多注册"（只看 onedev_ 家族）。
		expect(ok[1]?.detail).not.toContain("other_extension_tool");

		const fifth = surfaceItems({
			version: "0.1.0",
			modulePath: "/dist/index.js",
			toolNames: [...EXPECTED_ONEDEV_TOOLS, "onedev_doctor"],
		});
		expect(fifth[1]?.status).toBe("FAIL");
		expect(fifth[1]?.detail).toContain("onedev_doctor");

		const missing = surfaceItems({
			version: "0.1.0",
			modulePath: "/dist/index.js",
			toolNames: ["onedev_issue"],
		});
		expect(missing[1]?.status).toBe("FAIL");
		expect(missing[1]?.detail).toContain("onedev_frontier");

		const unknownHost = surfaceItems({ version: "", modulePath: "", toolNames: null });
		expect(unknownHost[0]?.status).toBe("FAIL");
		expect(unknownHost[1]?.status).toBe("FAIL");
	});

	it("🔴 --json：机器出口（stdout）可 JSON.parse，且 items 与注入的报告对象逐项相等", async () => {
		const { api, captured } = collect();
		const report = sampleReport();
		const seen: Array<{ account?: string; json: boolean }> = [];
		const chunks: string[] = [];
		registerDoctorCommand(api, {
			run: async (invocation) => {
				seen.push({ account: invocation.account, json: invocation.json });
				return report;
			},
			jsonExit: { stdoutIsTTY: false, writeStdout: (text) => void chunks.push(text) },
		});
		const handler = captured.commands[0]?.options.handler as unknown as (
			args: string,
			ctx: unknown
		) => Promise<void>;
		// pi-onedev#182：--json 的合同出口是机器字节流（非交互 ⇒ stdout），不再是被截断的 notify。
		const { ctx, notices } = ctxOf();
		await handler("--json work", { ...ctx, mode: "print" });
		expect(seen).toEqual([{ account: "work", json: true }]);
		const parsed = JSON.parse(chunks.join("")) as Report;
		expect(parsed.items).toEqual(report.items);
		expect(parsed.summary).toEqual(report.summary);
		expect(notices).toHaveLength(0);
	});

	it("文本模式：同一份报告渲染成人读文本（含状态词与总分）", async () => {
		const { api, captured } = collect();
		registerDoctorCommand(api, { run: async () => sampleReport("DEGRADED") });
		const handler = captured.commands[0]?.options.handler as unknown as (
			args: string,
			ctx: unknown
		) => Promise<void>;
		const { ctx, notices } = ctxOf();
		await handler("", ctx);
		expect(notices[0]?.message).toContain("DEGRADED");
		expect(notices[0]?.message).toContain("upstream.me");
		expect(notices[0]?.type).toBe("warning");
	});

	it("🔴 无 UI（print/json）时 --help / 未知参数也留下字节流（review r2 / P2-1）", async () => {
		// 病史：这两个分支曾经直调 `ctx.ui.notify`，绕过 `announce` —— print/json 模式下
		// notify 是空操作，于是 `pi -p "/onedev-doctor --help"` 实测 stdout 0B / stderr 0B /
		// exit 0：命令"执行了"，但用户与机器都拿不到任何字节。参数语义不变，只是通告面
		// 与报告出口用同一条判据（有 UI ⇒ notify，无 UI ⇒ stderr）。
		const { api, captured } = collect();
		const err: string[] = [];
		registerDoctorCommand(api, {
			run: async () => sampleReport(),
			jsonExit: { writeStderr: (text) => void err.push(text) },
		});
		const handler = captured.commands[0]?.options.handler as unknown as (
			args: string,
			ctx: unknown
		) => Promise<void>;

		const help = ctxOf({ hasUI: false, mode: "print" });
		await handler("--help", help.ctx);
		expect(help.notices, "无 UI 时 notify 是空操作，不应依赖它").toHaveLength(0);
		expect(err.join("")).toContain("/onedev-doctor [account]");

		err.length = 0;
		const bad = ctxOf({ hasUI: false, mode: "print" });
		await handler("--jsno", bad.ctx);
		expect(bad.notices).toHaveLength(0);
		expect(err.join("")).toContain("--jsno");
		expect(err.join("")).toContain("--json");
	});

	it("🔴 census：src/doctor/ 的通告只有一个出口（announce 体内的 ctx.ui.notify）", () => {
		// 按**目录**枚举而不是"我记得有 2 处"：doctor 的命令面是 `src/doctor/**`，任何模块
		// 直调 notify 都会在无 UI（print/json）下变成静默旁路（上一轮残留的两处正是如此）。
		// `announce` 是唯一允许触碰 notify 的地方 ⇒ 全目录恰好 1 处，且就在 command.ts 里。
		const dir = path.resolve(import.meta.dirname, "../../src/doctor");
		const hits: string[] = [];
		const walk = (d: string): void => {
			for (const entry of readdirSync(d, { withFileTypes: true })) {
				const full = path.join(d, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.isFile() && entry.name.endsWith(".ts")) {
					const src = readFileSync(full, "utf8");
					const n = src.match(/ctx\.ui\.notify\(/g)?.length ?? 0;
					for (let i = 0; i < n; i += 1) hits.push(path.relative(dir, full));
				}
			}
		};
		walk(dir);
		expect(hits, "src/doctor/ 里出现了 announce 之外的 ctx.ui.notify 调用点").toEqual([
			"command.ts",
		]);
		const source = readFileSync(path.join(dir, "command.ts"), "utf8");
		const idx = source.indexOf("ctx.ui.notify(");
		expect(source.slice(Math.max(0, idx - 200), idx)).toContain("if (canNotify)");
	});

	it("🔴 --help 只打用法；未知参数响亮报错且都不触发体检", async () => {
		const { api, captured } = collect();
		let runs = 0;
		registerDoctorCommand(api, {
			run: async () => {
				runs += 1;
				return sampleReport();
			},
		});
		const handler = captured.commands[0]?.options.handler as unknown as (
			args: string,
			ctx: unknown
		) => Promise<void>;
		const help = ctxOf();
		await handler("--help", help.ctx);
		expect(help.notices).toHaveLength(1);
		expect(help.notices[0]?.message).toContain("/onedev-doctor [account]");

		const bad = ctxOf();
		await handler("--jsno", bad.ctx);
		expect(bad.notices).toHaveLength(1);
		expect(bad.notices[0]?.message).toContain("--jsno");
		expect(bad.notices[0]?.message).toContain("--json");
		expect(bad.notices[0]?.type).toBe("error");
		expect(runs).toBe(0);
	});
});
