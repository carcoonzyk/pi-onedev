/**
 * pi-onedev — OneDev integration for the Pi coding agent (v2 现代化分层架构).
 *
 * Tool surface:
 *   Tier-1 常驻中枢 (Direct): onedev_issue (子母工单与全景树), onedev_comment (记忆留痕), onedev_ready (前沿探针)
 *   Tier-2 平台聚合 (Direct): onedev_act (claim/link/pulls/builds/iterations/projects/search)
 *   Tier-3 底层原子工具 (兼容与 Codemode 沙箱逃生门):
 *     onedev_context, onedev_projects, onedev_issues, onedev_comments,
 *     onedev_assignees, onedev_links, onedev_pulls, onedev_builds,
 *     onedev_search, onedev_iterations
 *
 * 协议注入：通过 before_agent_start 挂载《OneDev 施工闭环宪法》（Issue-as-Task-Anchor）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ONEDEV_PROTOCOL_SECTION } from "./protocol.js";
import { registerActTool } from "./tools/act.js";
import { registerAssigneesTool } from "./tools/assignees.js";
import { registerBuildsTool } from "./tools/builds.js";
import { registerCommentTool } from "./tools/comment.js";
import { registerCommentsTool } from "./tools/comments.js";
import { registerContextTool } from "./tools/context.js";
import { registerIssueTool } from "./tools/issue.js";
import { registerIssuesTool } from "./tools/issues.js";
import { registerIterationsTool } from "./tools/iterations.js";
import { registerLinksTool } from "./tools/links.js";
import { registerProjectsTool } from "./tools/projects.js";
import { registerPullsTool } from "./tools/pulls.js";
import { registerReadyTool } from "./tools/ready.js";
import { registerSearchTool } from "./tools/search.js";

function asSectionsContainer(opts: unknown): opts is { sections?: Record<string, string> } {
	return typeof opts === "object" && opts !== null;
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
	}

	// Tier-1 与 Tier-2 新一代分层聚合工具面
	registerIssueTool(api);
	registerCommentTool(api);
	registerActTool(api);

	// 原 11 工具注册面（保留作为底层原子兼容与 Codemode 逃生门）
	registerContextTool(api);
	registerProjectsTool(api);
	registerIssuesTool(api);
	registerCommentsTool(api);
	registerAssigneesTool(api);
	registerLinksTool(api);
	registerPullsTool(api);
	registerBuildsTool(api);
	registerSearchTool(api);
	registerReadyTool(api);
	registerIterationsTool(api);
}
