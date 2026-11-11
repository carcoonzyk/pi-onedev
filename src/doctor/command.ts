/**
 * 用户命令 `/onedev-doctor`（pi-onedev#176；决议 #170 §1/§4）。
 *
 * 三条边界：
 *  1. **不新增第五个 Agent 工具**：这是 `registerCommand`，报告**不** `sendMessage`/
 *     `sendUserMessage` ⇒ 不自动把诊断结果发给模型；文本进 `ctx.ui.notify`，`--json`
 *     另走机器出口（pi-onedev#182：非交互 ⇒ stdout，交互 ⇒ 落盘 + 通知点名路径）；
 *  2. **未知参数响亮报错**：用法错误以 error 级通知呈现，并点名参数与合法开关；
 *  3. **文本与 JSON 同源**：两者都渲染同一份 `DoctorReport`（run.ts 产出），这里只选渲染器。
 */
import type { DoctorInvocation } from "./args.js";
import { DOCTOR_USAGE, parseDoctorArgs } from "./args.js";
import {
	type DoctorJsonDelivery,
	type DoctorJsonExitDeps,
	deliverDoctorJson,
} from "./json-exit.js";
import { renderJson } from "./render-json.js";
import { renderText } from "./render-text.js";
import { runDoctor } from "./run.js";
import type { DoctorReport } from "./types.js";
import { DoctorUsageError } from "./usage-error.js";

/** 只需要 API 上的两个能力（registerCommand / getAllTools）——便于在测试里注入。 */
export interface DoctorCommandApi {
	registerCommand(
		name: string,
		options: {
			description?: string;
			handler: (args: string, ctx: DoctorCommandContext) => Promise<void>;
		}
	): void;
	getAllTools(): Array<{ name: string }>;
}

export interface DoctorCommandContext {
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
	/**
	 * 宿主运行模式（`ExtensionContext.mode`：tui | rpc | json | print）。
	 * 可选：老宿主 / 测试注入可能不传，此时出口判据退化到 "stdout 是否 TTY"。
	 */
	mode?: string;
}

export interface DoctorCommandDeps {
	/** 注入点只用于测试：生产恒为 `runDoctor`（同一份采集/映射/报告）。 */
	run?: (invocation: DoctorInvocation) => Promise<DoctorReport>;
	/**
	 * 注入点只用于测试：覆盖 JSON 出口的 IO 适配（stdout 写手 / TTY / env）。
	 * 生产不传 ⇒ fd 1 + `process.env`（见 json-exit.ts 的宿主接管说明）。
	 */
	jsonExit?: Partial<Pick<DoctorJsonExitDeps, "stdoutIsTTY" | "env" | "writeStdout">>;
}

export const DOCTOR_COMMAND_NAME = "onedev-doctor";

function toolNamesOf(api: DoctorCommandApi): readonly string[] | null {
	try {
		const tools = api.getAllTools();
		return Array.isArray(tools) ? tools.map((tool) => tool.name) : null;
	} catch {
		return null;
	}
}

export function registerDoctorCommand(api: DoctorCommandApi, deps: DoctorCommandDeps = {}): void {
	const run =
		deps.run ??
		((invocation: DoctorInvocation): Promise<DoctorReport> =>
			runDoctor({ account: invocation.account, toolNames: toolNamesOf(api) }));
	api.registerCommand(DOCTOR_COMMAND_NAME, {
		description: "只读全链体检（扩展/配置/UDS/daemon/账号/池队列/me/上游）；--json 同源",
		handler: async (args, ctx) => {
			let invocation: DoctorInvocation;
			try {
				invocation = parseDoctorArgs(args);
			} catch (err) {
				if (err instanceof DoctorUsageError) {
					ctx.ui.notify(err.message, "error");
					return;
				}
				throw err;
			}
			if (invocation.mode === "help") {
				ctx.ui.notify(DOCTOR_USAGE, "info");
				return;
			}
			const report = await run(invocation);
			const type = report.summary.verdict === "HEALTHY" ? "info" : "warning";
			if (!invocation.json) {
				ctx.ui.notify(renderText(report), type);
				return;
			}
			// `--json`：完整字节流走机器出口（stdout / 文件），与文本共用同一份报告对象。
			let delivery: DoctorJsonDelivery;
			const io = deps.jsonExit ?? {};
			try {
				delivery = deliverDoctorJson(renderJson(report), {
					mode: ctx.mode,
					stdoutIsTTY: io.stdoutIsTTY ?? process.stdout.isTTY,
					env: io.env ?? process.env,
					generatedAt: report.generatedAt,
					...(io.writeStdout === undefined ? {} : { writeStdout: io.writeStdout }),
				});
			} catch (err) {
				// 写不出去就响亮失败（点名路径）；绝不把截断的 notify 伪装成"机器可读"。
				ctx.ui.notify(
					`doctor --json 写出失败：${err instanceof Error ? err.message : String(err)}`,
					"error"
				);
				return;
			}
			// 非交互：stdout 就是出口，不能再 notify（会污染机器字节流，且 print/json 模式 UI 为空）。
			if (delivery.channel === "file") {
				ctx.ui.notify(`doctor JSON 已写入 ${delivery.path ?? "<未知路径>"}`, type);
			}
		},
	});
}
