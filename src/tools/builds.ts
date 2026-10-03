/**
 * 工具注册：`onedev_builds`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * list / get / logs（OneDev-specific）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as buildsOps from "../builds.js";
import { StringEnum, accountParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerBuildsTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_builds: list / get / logs (OneDev-specific)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_builds",
		label: "OneDev Builds",
		description:
			"onedev_builds(action[, ...]) — OneDev CI 构建：list（query 可选）/ get（buildId）/ logs（buildId，流式解码为文本）。触发：查构建状态/结果/日志、PR 构建搜索迭代。关键契约：logs 是流式全量（finished 构建整段 + 末 ~1000 条），**不支持 offset/count 切片**——要截取需自己对文本切片。失败：结构化信封按 code 分支；404 → buildId 无效。",
		promptSnippet: "OneDev builds: list / get / logs",
		parameters: Type.Object({
			action: StringEnum(["list", "get", "logs"], { description: "Builds action" }),
			buildId: Type.Optional(Type.Number({ description: "get/logs: internal build id" })),
			query: Type.Optional(Type.String({ description: "list: OneDev query criteria" })),
			limit: Type.Optional(Type.Number({ description: "list: max builds", default: 50 })),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "list":
						return JSON.stringify(
							await buildsOps.listBuilds(cli, { query: params.query, limit: params.limit }),
							null,
							2
						);
					case "get": {
						if (params.buildId === undefined) return "error: action=get requires buildId";
						return JSON.stringify(await buildsOps.getBuild(cli, params.buildId), null, 2);
					}
					case "logs": {
						if (params.buildId === undefined) return "error: action=logs requires buildId";
						return await buildsOps.getBuildLogs(cli, params.buildId);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
