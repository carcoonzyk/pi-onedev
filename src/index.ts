/**
 * pi-onedev — OneDev integration for the Pi coding agent (v2 现代化分层架构).
 *
 * Tool surface (精炼 4 工具面；传输默认 = UDS/daemon，pi-onedev#175):
 *   Tier-1 常驻中枢:
 *     - onedev_issue   : 工单生命周期与子母工单（Sub-issues）树状全景中枢
 *     - onedev_comment : 工程留痕与施工事实唯一锚点
 *     - onedev_ready   : Wayfinder 就绪前沿探针（无阻塞待认领叶子工单）
 *   Tier-2 平台聚合:
 *     - onedev_act     : 统一次要运维操作（claim/link/pulls/builds/iterations/projects/search）
 *   Tier-3 沙箱编排 (Codemode):
 *     - 导出 decompose / getTree / closeBatch 高阶批处理方法
 *
 * 协议注入：通过 before_agent_start 挂载《OneDev 施工闭环宪法》（Issue-as-Task-Anchor）。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { registerDoctorCommand } from "./doctor/command.js";
import { ONEDEV_PROTOCOL_SECTION } from "./protocol.js";
import { registerActTool } from "./tools/act.js";
import { registerCommentTool } from "./tools/comment.js";
import { registerIssueTool } from "./tools/issue.js";
import { registerReadyTool } from "./tools/ready.js";
import { closeAllLiveClients } from "./uds/live-clients.js";

function asSectionsContainer(opts: unknown): opts is { sections?: Record<string, string> } {
	return typeof opts === "object" && opts !== null;
}

/**
 * 收尾：关掉本轮在册的 UDS 客户端（pi-onedev#180 `close()` 的**可达**入口）。
 *
 * 🔴 r1 P2-1：`closeAllLiveClients()` 返回 `{closed, failed}`，而唯一生产调用方丢弃了它 ——
 * `uds/live-clients.ts` 声称的"失败计数返回、不静默吞掉"在生产上因此从未成立。收尾本身必须
 * 尽力而为（一个客户端失败不阻断其余），但失败**必须被点名**：走宿主通知面（系统消息，
 * 不进模型上下文，也不写日志）。
 */
function settleClients(ctx: ExtensionContext): void {
	const report = closeAllLiveClients();
	if (report.failed === 0) return;
	ctx.ui.notify(
		`onedev: ${String(report.failed)} 个 UDS 客户端关闭失败（已关闭 ${String(report.closed)}）；连接可能滞留到进程退出`,
		"warning"
	);
}

export default function register(api: ExtensionAPI): void {
	// 动态注入《OneDev 施工闭环宪法》（硬约束）
	if (typeof api.on === "function") {
		api.on("before_agent_start", (event: { systemPromptOptions?: unknown }) => {
			if (event?.systemPromptOptions && asSectionsContainer(event.systemPromptOptions)) {
				event.systemPromptOptions.sections = event.systemPromptOptions.sections ?? {};
				event.systemPromptOptions.sections.onedev_protocol = ONEDEV_PROTOCOL_SECTION;
			}
		});

		// 🔴 pi-onedev#180：客户端连接的生命周期终点（close() 的**可达**入口）。
		//  - `agent_settled`：本轮 agent 跑完且不再有重试/压缩/排队续跑 ⇒ 本轮的工具调用全部
		//    结束，把这一轮建过的客户端关掉（脚本模式 `pi -p` 也就是在这里收尾）；
		//  - `session_shutdown`：退出/重载/切会话 ⇒ 兜底关掉所有在册客户端。
		// 两者都由 `closeAllLiveClients()` 承担，幂等（先摘再关，每条只关一次）。
		api.on("agent_settled", (_event, ctx) => {
			settleClients(ctx);
		});
		api.on("session_shutdown", (_event, ctx) => {
			settleClients(ctx);
		});
	}

	// 注册现代化 4 工具面（3 个 Tier-1 核心 + 1 个 Tier-2 聚合）
	registerIssueTool(api);
	registerCommentTool(api);
	registerReadyTool(api);
	registerActTool(api);

	// 用户命令（**不是**第五个 Agent 工具）：只读全链体检；文本进 ui.notify，--json 走
	// stdout/文件机器出口（pi-onedev#176 / #182）。
	registerDoctorCommand(api);
}
