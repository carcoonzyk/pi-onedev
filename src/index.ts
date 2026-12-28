/**
 * pi-onedev — OneDev integration for the Pi coding agent (v2 现代化分层架构).
 *
 * Tool surface (真相源 = `./tool-surface.ts`；传输默认 = UDS/daemon，pi-onedev#175):
 *   10 叶（`#204` resolution 13558 §3 的 24 槽 × 8 叶终态 + 第 9 叶 migrate（#195/#196 移植）+ 第 10 叶 settings（#267）；`onedev_act` 已按 #214 五面拆出）:
 *     - onedev_issue    : 工单生命周期与子母工单（Sub-issues）树状全景中枢
 *     - onedev_comment  : 工程留痕与施工事实唯一锚点
 *     - onedev_frontier : Wayfinder 就绪前沿探针（无阻塞待认领叶子工单；原名 ready 硬改名）
 *     - onedev_pull     : PR（拉取请求）读取面
 *     - onedev_build    : 构建状态与日志面
 *     - onedev_plan     : 迭代 / 项目 / 工时 / 审计
 *     - onedev_meta     : 环境自检（context）与契约自省（schema）
 *     - onedev_attach   : 工单附件（上传 / 清单 / 下载落盘；octet-stream，64MB）
 *     - onedev_migrate  : 工单/评论迁移（dry-run 计划 + confirm 闸门 apply）
 *     - onedev_settings : 分支保护读-改-写（dry-run 默认 + confirm + 环境门控 + 快照/回读）
 *   内部模块 `./codemode.ts`（批量编排；**不进任何声明面**；pi-onedev#218 / 决策 #13558 §6）:
 *     - decompose / getTree / closeBatch 是 `onedev_issue` 三条批量路径（create.subIssues /
 *       get(method:"get_sub_issues") / close.refs）的**内部实现**：不注册工具、不进 golden、
 *       不是第二条可达入口；旧「沙箱编排 / 高阶 SDK」的承诺在实装中从未成立，随本票撤回。
 *
 * 🔴 露出面（pi-onedev#200 / pi-app-drawer#20 决策 2）：**全部工具 `exposure: "deferred"`**，
 * 模型经 `app_drawer` 按需发现——它们不再常驻系统提示词。本文件只做接线：
 *   - 工具注册面 → `./tools/*.ts`（每个工具自带 `outputSchema`，结构化返回在 `./tool-runtime.ts`）；
 *   - 抽屉上架与《OneDev 施工闭环宪法》的**唯一**入口 → `./app-drawer.ts`（原文仍在 `./protocol.ts`）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { type DrawerAttempt, ensureAppRegistered } from "./app-drawer.js";
import { registerDoctorCommand } from "./doctor/command.js";
import { registerAttachTool } from "./tools/attach.js";
import { registerBuildTool } from "./tools/build.js";
import { registerCommentTool } from "./tools/comment.js";
import { registerIssueTool } from "./tools/issue.js";
import { registerMetaTool } from "./tools/meta.js";
import { registerMigrateTool } from "./tools/migrate.js";
import { registerPlanTool } from "./tools/plan.js";
import { registerPullTool } from "./tools/pull.js";
import { registerSettingsTool } from "./tools/settings.js";
import { registerFrontierTool } from "./tools/ready.js";
import { closeAllLiveClients } from "./uds/live-clients.js";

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

/**
 * 抽屉接缝的**终检相位**（`session_start`）：入队 + 认领双条件，任一不成立就报错。
 *
 * 🔴 决策 2 的两条禁区在这里体现：**不退回** `before_agent_start`（宪法不回流系统提示词），
 * 也不**锁死**单工具隔离调用（`onedev_*` 仍可被显式点名直接调用，工具面不因抽屉缺席而消失）。
 * 缺席/未认领是宿主配置事实，只能由人修，所以报错走 `ui.notify`（系统消息，不进模型上下文）。
 */
function notifyDrawerProblem(ctx: ExtensionContext, attempt: DrawerAttempt): void {
	if (attempt.problem === null) return;
	ctx.ui.notify(`pi-onedev: ${attempt.problem.message}`, "error");
}

export default function register(api: ExtensionAPI): void {
	// 🔴 相 1：桥已在场就立刻入队（插件先于抽屉加载也有效）。此处没有 `ctx`，故障不报——
	// 相 2 的 `session_start` 才是终检点（决策 2：双相幂等，缺抽屉在会话内必被点名）。
	ensureAppRegistered();

	if (typeof api.on === "function") {
		// 🔴 相 2：幂等补注册 + 终检（同一座桥只入队一次，见 `./app-drawer.ts` 的 `WeakSet`）。
		api.on("session_start", (_event, ctx) => {
			notifyDrawerProblem(ctx, ensureAppRegistered());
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

	// 注册 10 叶（注册序 = `EXPECTED_ONEDEV_TOOLS` = `tool-surface-map.ts` 的叶序；
	// golden 的数组下标即注册序，故这里的顺序是契约的一部分）。
	registerIssueTool(api);
	registerCommentTool(api);
	registerFrontierTool(api);
	registerPullTool(api);
	registerBuildTool(api);
	registerPlanTool(api);
	registerMetaTool(api);
	registerAttachTool(api);
	registerMigrateTool(api);
	registerSettingsTool(api);

	// 用户命令（**不是** Agent 工具）：只读全链体检；文本进 ui.notify，--json 走
	// stdout/文件机器出口（pi-onedev#176 / #182）。
	registerDoctorCommand(api);
}
