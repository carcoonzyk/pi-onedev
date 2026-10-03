/**
 * 工具注册：`onedev_pulls`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * list / get（v1 只读）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as pullsOps from "../pulls.js";
import { StringEnum, accountParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerPullsTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_pulls: list / get (read-only v1)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_pulls",
		label: "OneDev Pull Requests",
		description:
			"onedev_pulls(action[, ...]) — OneDev PR（v1 只读）：list（query 可选）/ get（pullId）。触发：查 PR 列表/详情、找 review 目标。关键契约：pullId 是内部 id，需先 list 解析；query 用 OneDev 语法。失败：结构化信封按 code 分支；404 → id 无效。",
		promptSnippet: "OneDev pulls: list / get",
		parameters: Type.Object({
			action: StringEnum(["list", "get"], { description: "Pulls action" }),
			query: Type.Optional(Type.String({ description: "list: OneDev query criteria" })),
			pullId: Type.Optional(Type.Number({ description: "get: internal pull request id" })),
			limit: Type.Optional(Type.Number({ description: "list: max pulls", default: 50 })),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				if (params.action === "get") {
					if (params.pullId === undefined) return "error: action=get requires pullId";
					return JSON.stringify(await pullsOps.getPull(cli, params.pullId), null, 2);
				}
				return JSON.stringify(
					await pullsOps.listPulls(cli, { query: params.query, limit: params.limit }),
					null,
					2
				);
			});
		},
	});
}
