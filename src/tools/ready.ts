/**
 * 工具注册：`onedev_ready`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * wayfinder 前沿查询：非终态 + 未指派 + （blockingSpecIds 给定时）无开放阻塞链。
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
			'onedev_ready(project[, ...]) — wayfinder frontier：非终态（closedStates 配置，默认 ["Closed"]）+ 未指派 + （blockingSpecIds 给定时）无开放阻塞链。排除 wayfinder:map 根工单及有 Sub Issues 的父工单，仅返可认领的叶子工单。触发：wayfinder 地图推进——找可认领 ticket、查 ready frontier；支持 titlePrefix/query 服务端过滤。关键契约：blockingSpecIds 是实例配置的 link spec id（stock OneDev 无专门 blocking），方向性——仅入边阻塞，SOURCE 侧开放邻居不阻塞。失败：结构化信封按 code 分支。',
		promptSnippet: "OneDev ready: open+unassigned+unblocked frontier",
		parameters: Type.Object({
			project: Type.String({ description: "project path to scan" }),
			blockingSpecIds: Type.Optional(
				Type.Array(Type.Number(), {
					description:
						'link spec ids treated as "blocking" (directional: only incoming edges block — an open SOURCE-side neighbor never blocks); omit to skip blocking filter',
				})
			),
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
					project: params.project,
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
