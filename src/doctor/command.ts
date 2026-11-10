/**
 * 用户命令 `/onedev-doctor`（pi-onedev#176；决议 #170 §1/§4）。
 *
 * 三条边界：
 *  1. **不新增第五个 Agent 工具**：这是 `registerCommand`，报告只进 `ctx.ui.notify`，
 *     **不** `sendMessage`/`sendUserMessage` ⇒ 不自动把诊断结果发给模型；
 *  2. **未知参数响亮报错**：用法错误以 error 级通知呈现，并点名参数与合法开关；
 *  3. **文本与 JSON 同源**：两者都渲染同一份 `DoctorReport`（run.ts 产出），这里只选渲染器。
 */
import type { DoctorInvocation } from "./args.js";
import { DOCTOR_USAGE, parseDoctorArgs } from "./args.js";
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
}

export interface DoctorCommandDeps {
	/** 注入点只用于测试：生产恒为 `runDoctor`（同一份采集/映射/报告）。 */
	run?: (invocation: DoctorInvocation) => Promise<DoctorReport>;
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
			const text = invocation.json ? renderJson(report) : renderText(report);
			ctx.ui.notify(text, report.summary.verdict === "HEALTHY" ? "info" : "warning");
		},
	});
}
