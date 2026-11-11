/**
 * 守卫：`/onedev-doctor --json` 的机器可读出口（pi-onedev#182）。
 *
 * ---------------------------------------------------------------------------
 * 病史（真机 TUI 验收 NOTES-2 + `pi -p` 实测）
 * ---------------------------------------------------------------------------
 * 报告原先只有 `ctx.ui.notify` 一个出口，于是 `--json` 在两个真实使用面上都不可用：
 *  - TUI：notify 约 30 行后被截断/覆盖 —— "可复制"做不到；
 *  - `pi -p`：print/json 模式**没有 UI**（pi docs/extensions.md「JSON and print modes
 *    have no UI」），命令真的执行了，stdout 却一个字节都没有。
 *
 * 本守卫不看"调用了哪个函数"，只看**生产路径真的交付了什么字节**：
 *  1. 非交互（mode=print）⇒ `process.stdout` 上是完整 JSON，可 `JSON.parse`，且与注入
 *     的报告对象逐字段相等（同源，不是第二份拼装）；
 *  2. 交互（mode=tui）⇒ `$XDG_STATE_HOME/pi-onedev/doctor-<ts>.json` 存在、可解析、
 *     与报告相等，通知点名这个路径；并且 **stdout 零字节**（裸 JSON 不得注入 TUI）；
 *  3. 文本模式照旧只 notify：不写 stdout、不落盘（"文本与 JSON 同源"的另一半没被换掉）。
 *
 * 🔴 变异自证：删掉 `command.ts` 里的 `deliverDoctorJson(...)` 调用（只留 notify），
 * 用例 1 红在 "stdout 为空 / Unexpected end of JSON input"、用例 2 红在 "文件不存在"
 * （日志在 /mnt/tmp/pi-onedev-w8-evidence/）。
 *
 * 通过产物里的 `registerDoctorCommand` 注册真实命令 handler（与 `index.ts` 调的是同一个
 * 函数），只注入 `run`（一份固定报告）——命令外壳与交付路径都是生产代码。本文件不引用
 * `dist/index.js`、不执行任何业务工具、不装业务环境。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const JSON_EXIT = new URL("../../dist/doctor/json-exit.js", import.meta.url).href;
const { DOCTOR_COMMAND_NAME, registerDoctorCommand } = (await import(
	"../../dist/doctor/command.js"
)) as {
	DOCTOR_COMMAND_NAME: string;
	registerDoctorCommand: (
		api: unknown,
		deps?: {
			run?: () => Promise<Report>;
			jsonExit?: {
				stdoutIsTTY?: boolean;
				env?: Record<string, string | undefined>;
				writeStdout?: (text: string) => void;
				writeStderr?: (text: string) => void;
			};
		}
	) => void;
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
	commands: Array<{ name: string; options: { handler: (...a: never[]) => unknown } }>;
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

function sampleReport(): Report {
	const items = [
		{ id: "extension.surface", status: "PASS", detail: "pi-onedev 0.1.0", hint: "" },
		{ id: "upstream.me", status: "PASS", detail: "HTTP 200", hint: "" },
	];
	return {
		generatedAt: "2026-11-11T06:21:23.749Z",
		account: "work",
		server: "https://www.onedev.test",
		configPath: "/mnt/tmp/pi-onedev-w8-evidence/config.json",
		daemonStartedByDoctor: false,
		items,
		notes: ["note"],
		summary: {
			verdict: "HEALTHY",
			total: items.length,
			pass: items.length,
			warn: 0,
			fail: 0,
			notRun: 0,
		},
	};
}

/** 真实注册面 → 命令 handler（与 index.ts 调用同一个 registerDoctorCommand）。 */
function handlerOf(
	report: Report,
	jsonExit?: {
		stdoutIsTTY?: boolean;
		env?: Record<string, string | undefined>;
		writeStdout?: (text: string) => void;
		writeStderr?: (text: string) => void;
	}
): (args: string, ctx: unknown) => Promise<void> {
	const { api, captured } = collect();
	registerDoctorCommand(api, {
		run: async () => report,
		...(jsonExit === undefined ? {} : { jsonExit }),
	});
	const command = captured.commands.find((c) => c.name === DOCTOR_COMMAND_NAME);
	if (command === undefined) throw new Error("注册面里没有 onedev-doctor 命令");
	return command.options.handler as unknown as (args: string, ctx: unknown) => Promise<void>;
}

interface Notify {
	message: string;
	type: string | undefined;
}

/**
 * 注入 `hasUI` 与 `mode`：宿主在 print/json 模式注入的是 `noOpUIContext`（notify 是**空操作**），
 * docs/extensions.md 的原文是"JSON and print modes have no UI"。所以"用 notify 宣告路径"在
 * 这两种模式下等于**没宣告**——P2-1 的病。
 */
function ctxOf(mode: string | undefined, hasUI?: boolean): { ctx: unknown; notices: Notify[] } {
	const notices: Notify[] = [];
	return {
		ctx: {
			ui: { notify: (message: string, type?: string) => void notices.push({ message, type }) },
			mode,
			...(hasUI === undefined ? {} : { hasUI }),
		},
		notices,
	};
}

/** stdout 字节捕获：`jsonExit.writeStdout` 是生产 `writeFd1` 的测试注入点。 */
function captureStdout(): { chunks: string[]; writeStdout: (text: string) => void } {
	const chunks: string[] = [];
	return { chunks, writeStdout: (text: string) => void chunks.push(text) };
}

/** stderr 字节捕获：无 UI 时"路径/失败"的唯一可观测出口（生产是 fd 2）。 */
function captureStderr(): { chunks: string[]; writeStderr: (text: string) => void } {
	const chunks: string[] = [];
	return { chunks, writeStderr: (text: string) => void chunks.push(text) };
}

// 🚫 不写 /tmp：仓库纪律是测试/证据落 /mnt/tmp（其它环境允许显式覆盖或退化到系统临时目录）。
const TMP_BASE = process.env.PI_TEST_TMP ?? (existsSync("/mnt/tmp") ? "/mnt/tmp" : os.tmpdir());

const dirs: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(TMP_BASE, prefix));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

describe("guard: doctor --json 的机器可读出口（pi-onedev#182）", () => {
	it("🔴 非交互（print）：stdout 是完整 JSON，与报告对象逐字段相等", async () => {
		const report = sampleReport();
		const out = captureStdout();
		const handler = handlerOf(report, { stdoutIsTTY: false, writeStdout: out.writeStdout });
		const { ctx, notices } = ctxOf("print");
		await handler("--json", ctx);

		const parsed = JSON.parse(out.chunks.join("")) as Report;
		expect(parsed).toEqual(report);
		expect(parsed.items.map((i) => i.status)).toEqual(report.items.map((i) => i.status));
		// 机器出口就是 stdout：不得再混入 notify 文案（print 模式 UI 为空，且会污染字节流）。
		expect(notices).toHaveLength(0);
	});

	it("🔴 交互（tui）：写出完整 JSON 文件，通知点名路径，stdout 零字节", async () => {
		const stateHome = tempDir("pi-onedev-w8-json-");
		vi.stubEnv("XDG_STATE_HOME", stateHome);
		const report = sampleReport();
		const out = captureStdout();
		const handler = handlerOf(report, { writeStdout: out.writeStdout });
		const { ctx, notices } = ctxOf("tui");
		await handler("--json work", ctx);

		const filePath = path.join(
			stateHome,
			"pi-onedev",
			`doctor-${report.generatedAt.replace(/[:.]/g, "-")}.json`
		);
		expect(existsSync(filePath), `tui 出口没有写文件：${filePath}`).toBe(true);
		expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual(report);
		// 通知必须点名路径（否则用户拿不到"可复制"的那一份）。
		expect(notices).toHaveLength(1);
		expect(notices[0]?.message).toContain(filePath);
		expect(notices[0]?.type).toBe("info");
		// 裸 JSON 不得注入 TUI 的 stdout。
		expect(out.chunks).toEqual([]);
	});

	it("🔴 生产默认写手：宿主接管 process.stdout.write 后，字节仍到达真实 stdout（fd 1）", () => {
		// 复刻宿主的 output-guard（core/output-guard.js 的 takeOverStdout）：把
		// process.stdout.write 改成转投 stderr。扩展若用它写 JSON ⇒ 子进程 stdout 为空、
		// JSON.parse 失败；只有 `writeSync(1, …)` 能穿过这层接管。
		const script = [
			"process.stdout.write = (chunk) => { process.stderr.write(String(chunk)); return true; };",
			`const { deliverDoctorJson } = await import(${JSON.stringify(JSON_EXIT)});`,
			'deliverDoctorJson(JSON.stringify({ probe: 42 }), { mode: "print", stdoutIsTTY: false, env: {}, generatedAt: "2026-11-11T00:00:00.000Z" });',
		].join("\n");
		const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			encoding: "utf8",
			timeout: 20_000,
		});
		expect(JSON.parse(stdout)).toEqual({ probe: 42 });
	});

	it("🔴 headless（mode=json, hasUI=false）：文件写出 + 路径写 stderr（notify 是空操作）", async () => {
		const stateHome = tempDir("pi-onedev-w8-headless-");
		vi.stubEnv("XDG_STATE_HOME", stateHome);
		const report = sampleReport();
		const out = captureStdout();
		const err = captureStderr();
		const handler = handlerOf(report, {
			writeStdout: out.writeStdout,
			writeStderr: err.writeStderr,
		});
		const { ctx, notices } = ctxOf("json", false);
		await handler("--json", ctx);

		const filePath = path.join(
			stateHome,
			"pi-onedev",
			`doctor-${report.generatedAt.replace(/[:.]/g, "-")}.json`
		);
		// 产物必须真的存在且可解析（不是"调了个函数"）。
		expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual(report);
		// 🔴 P2-1：json 模式的 stdout 是宿主事件流，路径只能走 stderr；notify 此时是空操作。
		expect(err.chunks.join(""), "无 UI 时路径必须出现在 stderr").toContain(filePath);
		expect(notices, "无 UI 时 notify 是空操作，不能作为唯一出口").toHaveLength(0);
		expect(out.chunks, "裸 JSON 不得注入 json 模式的协议流").toEqual([]);
	});

	it("🔴 写失败且无 UI：stderr 响亮点名失败（不再被空 notify 吞掉）", async () => {
		const err = captureStderr();
		const boom = (): never => {
			throw new Error("EPIPE: broken pipe");
		};
		const handler = handlerOf(sampleReport(), {
			stdoutIsTTY: false,
			writeStdout: boom,
			writeStderr: err.writeStderr,
		});
		const { ctx, notices } = ctxOf("print", false);
		await handler("--json", ctx);

		const stderr = err.chunks.join("");
		expect(stderr, "写失败必须留下可观测字节").toContain("doctor --json 写出失败");
		expect(stderr).toContain("EPIPE");
		expect(notices).toHaveLength(0);
	});

	it("🔴 落盘失败（真实 ENOTDIR）且无 UI：stderr 点名路径与原因", async () => {
		const report = sampleReport();
		const err = captureStderr();
		const out = captureStdout();
		const handler = handlerOf(report, {
			// /dev/null 是字符设备 ⇒ 在它下面 mkdir 必然 ENOTDIR（真实失败，不是注入的假错）。
			env: { XDG_STATE_HOME: "/dev/null/pi-onedev" },
			writeStdout: out.writeStdout,
			writeStderr: err.writeStderr,
		});
		const { ctx, notices } = ctxOf("tui", false);
		await handler("--json", ctx);

		expect(err.chunks.join("")).toContain("doctor --json 写出失败");
		expect(notices).toHaveLength(0);
	});

	it("文本模式照旧：只 notify 人读报告，不写 stdout、不落盘", async () => {
		const stateHome = tempDir("pi-onedev-w8-text-");
		vi.stubEnv("XDG_STATE_HOME", stateHome);
		const out = captureStdout();
		const handler = handlerOf(sampleReport(), { writeStdout: out.writeStdout });
		const { ctx, notices } = ctxOf("tui");
		await handler("", ctx);

		expect(out.chunks).toEqual([]);
		expect(notices).toHaveLength(1);
		expect(notices[0]?.message).toContain("upstream.me");
		expect(notices[0]?.message).not.toContain('"items"');
		expect(existsSync(path.join(stateHome, "pi-onedev"))).toBe(false);
	});
});
