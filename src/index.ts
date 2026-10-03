/**
 * pi-onedev — OneDev integration for the Pi coding agent (v1).
 *
 * Tool surface (SPEC): onedev_context, onedev_projects, onedev_issues,
 * onedev_comments, onedev_assignees (claim), onedev_links, onedev_pulls,
 * onedev_builds, onedev_search, onedev_ready.
 * v2 candidate: onedev_iterations (read-only list/get, infra#12).
 *
 * Auth v1: ~/.config/pi-onedev/config.json (0600) + PI_ONEDEV_TOKEN env
 * override; every tool takes an optional `account` parameter. See config.ts.
 *
 * ---------------------------------------------------------------------------
 * 本文件是**接线面**，不是实现面（pi-onedev#45：929 行 → 接线 + src/tools/*.ts）
 * ---------------------------------------------------------------------------
 * 每个工具一个文件（`src/tools/<tool>.ts`），与 `docs/agents/onedev.md` §约定
 * 「工具实现拆到 src/tools/，注册面留在 src/index.ts」对齐。横切的两块也已抽出：
 *   - `src/tool-params.ts`  参数 schema 工厂（typebox 运行时 import 的唯一入口）
 *   - `src/tool-runtime.ts` 凭据解析 / 错误信封 / 配置态读取
 *
 * 🔴 注册顺序即工具面契约的一部分：以下 11 次 registerTool 的顺序与拆分前逐字一致，
 *    名字清单的真相源是 `src/tool-surface.ts`（#43），由 `test/smoke.test.ts`
 *    （本仓产物面）与 `scripts/check-version-matrix.sh`（0.99.2 / 1.0.0 双宿主面）
 *    两处共用核对。**新增/删除/改名工具必须同步改那份名单，否则门禁判红。**
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerAssigneesTool } from "./tools/assignees.js";
import { registerBuildsTool } from "./tools/builds.js";
import { registerCommentsTool } from "./tools/comments.js";
import { registerContextTool } from "./tools/context.js";
import { registerIssuesTool } from "./tools/issues.js";
import { registerIterationsTool } from "./tools/iterations.js";
import { registerLinksTool } from "./tools/links.js";
import { registerProjectsTool } from "./tools/projects.js";
import { registerPullsTool } from "./tools/pulls.js";
import { registerReadyTool } from "./tools/ready.js";
import { registerSearchTool } from "./tools/search.js";

export default function register(api: ExtensionAPI): void {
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
