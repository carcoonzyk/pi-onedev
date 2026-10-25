/**
 * 工具注册：`onedev_ready`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * wayfinder 前沿查询：非终态 + 未指派 + 叶子 + （mapRef 给定时）属该地图 + 无开放阻塞链。
 * `blockingSpecIds` 自 pi-onedev#82 起是**必填**：缺省 = 结构化 VALIDATION 错误（fail-closed），
 * 显式 `[]` = 关闭过滤且返回体带 `blockingFilterApplied:false`。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as readyOps from "../ready.js";
import { accountParam, verboseParam } from "../tool-params.js";
import { makeClient, run, stateConfig } from "../tool-runtime.js";

export function registerReadyTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_ready: wayfinder frontier query
	// open + no unclosed blocking deps + unassigned
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_ready",
		label: "OneDev Ready",
		description:
			'onedev_ready(project | mapRef, blockingSpecIds[, ...]) — wayfinder frontier：非终态（closedStates 配置，默认 ["Closed"]）+ 未指派 + 叶子工单（无 Sub Issues）+ （mapRef 给定时）属于该地图 + （blockingSpecIds 非空时）无开放阻塞链。除阻塞过滤外全部下推为单条 query（恒 1 请求）。触发：wayfinder 地图推进——找可认领 ticket、查 ready frontier；mapRef 把前沿锚定到某张地图（如 "pi-onedev#84"），省略则按整项目扫描。关键契约：blockingSpecIds 必填（pi-onedev#82 fail-closed）——缺省是 VALIDATION 错误（拒绝把「未过滤候选」当 frontier 返回），给 spec id 数组（如 [3]）即按入边开放阻塞过滤，显式 [] 表示本实例不设阻塞 spec（返回体 blockingFilterApplied:false，此时 readyCount 不是 frontier）；方向性——仅入边阻塞，SOURCE 侧开放邻居不阻塞。失败：结构化信封按 code 分支。',
		promptSnippet: "OneDev ready: open+unassigned+unblocked frontier",
		parameters: Type.Object({
			project: Type.Optional(
				Type.String({
					description:
						"project path to scan（完整路径）。给 mapRef 时可省——此时项目取 mapRef 的项目前缀；两者都给且不一致会 fail-fast 报错，不发请求",
				})
			),
			mapRef: Type.Optional(
				Type.String({
					description:
						'wayfinder map 锚点（既有引用文法："#84" / "pi-onedev#84" / "84"）；给定时前沿只含该地图的 Sub Issues 子单。"#84"/"84" 需配合 project',
				})
			),
			blockingSpecIds: Type.Array(Type.Number(), {
				description:
					'REQUIRED (pi-onedev#82 fail-closed). link spec ids treated as "blocking" (directional: only incoming edges block); omit ⇒ VALIDATION error, zero requests. Pass [] to explicitly disable the filter — the result then carries blockingFilterApplied:false and its readyCount is NOT a frontier. Values must be positive integers (spec ids).',
			}),
			limit: Type.Optional(Type.Number({ description: "max ready issues returned", default: 50 })),
			titlePrefix: Type.Optional(
				Type.String({ description: 'ready: optional `"Title" contains "<prefix>"` filter' })
			),
			query: Type.Optional(
				Type.String({ description: "ready: extra raw OneDev query criteria (and-appended last)" })
			),
			closedStates: Type.Optional(
				Type.Array(Type.String(), {
					description:
						'ready: terminal state names to exclude (defaults from config closedStates, ["Closed"])',
				})
			),
			verbose: verboseParam(),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				const r = await readyOps.readyIssues(cli, {
					...(params.project ? { project: params.project } : {}),
					...(params.mapRef ? { mapRef: params.mapRef } : {}),
					blockingSpecIds: params.blockingSpecIds,
					limit: params.limit,
					verbose: params.verbose,
					// F (vNext): config-injected terminal states when not overridden per call.
					...(params.closedStates
						? { closedStates: params.closedStates }
						: { closedStates: stateConfig().closedStates }),
					...(params.titlePrefix ? { titlePrefix: params.titlePrefix } : {}),
					...(params.query ? { query: params.query } : {}),
				});
				return JSON.stringify(r, null, 2);
			});
		},
	});
}
