/**
 * 工具注册：`onedev_projects`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * list / get / create（#1 foolproof cloneUrl）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as projectsOps from "../projects.js";
import { StringEnum, accountParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerProjectsTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_projects: list / get / create  (#1 foolproof cloneUrl)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_projects",
		label: "OneDev Projects",
		description:
			"onedev_projects(action[, ...]) — OneDev 项目。list（分页 brief，含 cloneUrl/sshUrl/webUrl）/ get（数字 id 或扁平路径）/ create（name→返回 cloneUrl）。触发：要 clone 仓库、找项目、新建项目。关键契约：OneDev 用扁平 projectPath（a/b/c），非 Gitea owner/repo；cloneUrl 直接用返回值，勿手拼。失败：404 → 路径不存在。",
		promptSnippet: "OneDev projects: list / get / create (returns cloneUrl)",
		parameters: Type.Object({
			action: StringEnum(["list", "get", "create"], { description: "Projects action" }),
			account: accountParam(),
			ref: Type.Optional(
				Type.String({
					description: "get: numeric project id or flat path (e.g. pi-onedev-smoke or a/b/c)",
				})
			),
			name: Type.Optional(
				Type.String({
					description: "create: project name (= flat path segment, e.g. my-group/my-project)",
				})
			),
			description: Type.Optional(Type.String({ description: "create: project description" })),
			limit: Type.Optional(Type.Number({ description: "list: max projects", default: 100 })),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "list": {
						const r = await projectsOps.listProjects(cli, { limit: params.limit });
						return JSON.stringify(r, null, 2);
					}
					case "get": {
						if (!params.ref) return "error: action=get requires ref (id or path)";
						const r = await projectsOps.getProject(cli, params.ref);
						return JSON.stringify(r, null, 2);
					}
					case "create": {
						if (!params.name) return "error: action=create requires name";
						const created = await projectsOps.createProject(cli, {
							name: params.name,
							description: params.description,
						});
						let full: unknown;
						try {
							full = await projectsOps.getProject(cli, String(created.id));
						} catch {
							full = null;
						}
						return JSON.stringify(
							{
								...created,
								project: full,
								hint: `clone: git clone ${created.cloneUrl ?? created.webUrl ?? "<unknown>"}`,
							},
							null,
							2
						);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
