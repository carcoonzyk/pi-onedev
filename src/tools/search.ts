/**
 * 工具注册：`onedev_search`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * 裸 OneDev issue 查询语言。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as searchOps from "../search.js";
import { accountParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerSearchTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_search: raw OneDev issue query
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_search",
		label: "OneDev Search",
		description:
			'onedev_search(q[, project][, limit]) — OneDev issue 查询语言搜索。触发：复杂筛选（状态+标题+字段组合）单次拿结果。关键契约：字段名**和**值都要双引号（例：`"State" is "Open"`）；可选 project 限定范围。失败：结构化信封按 code 分支；语法错 → VALIDATION。',
		promptSnippet: "OneDev search: issue query language",
		parameters: Type.Object({
			q: Type.String({ description: "Raw OneDev query criteria" }),
			project: Type.Optional(Type.String({ description: "scope results to a project path" })),
			limit: Type.Optional(Type.Number({ description: "max hits", default: 50 })),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				const r = await searchOps.searchIssues(cli, {
					q: params.q,
					project: params.project,
					limit: params.limit,
				});
				return JSON.stringify(r, null, 2);
			});
		},
	});
}
