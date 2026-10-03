/**
 * 工具注册：`onedev_assignees`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * set / clear / claim / get —— claim 有防竞争语义（写前复查 + 写后回读校验）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as assigneesOps from "../assignees.js";
import { StringEnum, accountParam, projectScopeParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerAssigneesTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_assignees: set / clear / claim / get — claim has anti-race semantics
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_assignees",
		label: "OneDev Assignees",
		description:
			"onedev_assignees(action, ref[, ...]) — OneDev issue 指派：get（查当前）/ set（替换为 users[]）/ clear（清空）/ claim（认领，可指定 user）。触发：指派/认领 issue、查谁负责。关键契约：claim 防竞争——写前复查未指派 + 写后回读校验，并发争用返持有人（不覆盖、不静默失败）。失败：结构化信封按 code 分支。",
		promptSnippet: "OneDev assignees: set / clear / claim (anti-race)",
		parameters: Type.Object({
			action: StringEnum(["get", "set", "clear", "claim"], { description: "Assignees action" }),
			ref: Type.String({ description: 'issue reference: "projectPath#12", "#12" or "12"' }),
			project: projectScopeParam(),
			users: Type.Optional(
				Type.Array(Type.String(), {
					description: "set: usernames to assign (replaces current list)",
					minItems: 1,
				})
			),
			user: Type.Optional(
				Type.String({ description: "claim: username (defaults to the account's own user)" })
			),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "get":
						return JSON.stringify(
							await assigneesOps.getAssignees(cli, params.ref, params.project),
							null,
							2
						);
					case "set": {
						if (!params.users) return "error: action=set requires users[]";
						const r = await assigneesOps.setAssignees(cli, {
							ref: params.ref,
							users: params.users,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					case "clear": {
						const r = await assigneesOps.clearAssignees(cli, {
							ref: params.ref,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					case "claim": {
						const r = await assigneesOps.claimIssue(cli, {
							ref: params.ref,
							user: params.user,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
