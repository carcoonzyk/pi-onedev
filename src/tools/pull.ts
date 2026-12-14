/**
 * 工具注册：`onedev_pull`（pi-onedev#214 —— `onedev_act` 五面拆出之一）。
 *
 * 叶 = pull（1 槽 = `pulls`）：PR 列表与详情。**单动作叶不设 `action` 开关**
 * （与 `onedev_frontier` 同形态）—— 一个叶一条最短路径，槽 id 就是工具名
 * （`src/tool-surface-map.ts` 的"槽 = 事实坐标"规则）。
 *
 * 为什么值得独立成叶（`#204` §1 判据 = 失败信封族）：PR 有**自己的资源实体与分页语义**
 * （`GET /pulls` / `GET /pulls/{id}`），与工单、构建、附件都不共享失败面；旧聚合工具把
 * 9 个实体塞在同一个 `action` 枚举里，模型必须先读 34 个参数才知道该给哪个。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as pullsOps from "../pulls.js";
import { assertParamFace } from "../runtime/param-face.js";
import { accountParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run } from "../tool-runtime.js";

function json(payload: unknown): string {
	return JSON.stringify(payload, null, 2);
}

export function registerPullTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_pull",
		label: "OneDev Pull",
		description:
			"onedev_pull(...) — 读取 OneDev PR（拉取请求）：列表（query/limit，信封带 returned/truncated/nextOffset）或按 pullId 取单条详情。只读面，无写路径；写/合入/评审属 PR 写工具票（pi-onedev#36 未落地），本叶不冒充。失败走结构化信封（AUTH / NOT_FOUND / UPSTREAM / CANCELLED），按 code 分支。",
		promptSnippet: "OneDev pull requests: list/detail (read-only)",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
		parameters: Type.Object({
			pullId: Type.Optional(Type.Number({ description: "pulls get: PR ID" })),
			query: Type.Optional(Type.String({ description: "pulls: 查询语法过滤字符串" })),
			limit: Type.Optional(Type.Number({ description: "列表查询最大条数 (默认 50)", default: 50 })),
			account: accountParam(),
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, params, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：单动作叶 —— 未知键一律零 HTTP VALIDATION。
				assertParamFace("onedev_pull", params);
				const cli = await makeClient(params.account, signal);
				if (params.pullId !== undefined) {
					return json(await pullsOps.getPull(cli, params.pullId));
				}
				// `#112`：列表类响应统一带 {returned, truncated, nextOffset}（单一真相：list-envelope.ts）。
				return json(await pullsOps.listPulls(cli, { query: params.query, limit: params.limit }));
			});
		},
	});
}
