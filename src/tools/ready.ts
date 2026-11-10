/**
 * 工具注册：`onedev_ready`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * wayfinder 前沿查询：非终态 + 未指派 + 叶子 + （mapRef 给定时）属该地图 + 无开放阻塞链。
 * 自 pi-onedev#72 起阻塞轴也是**服务端谓词**且**恒开**：`blockingLinkNames` 默认
 * `["Blocked By"]`（#97 给 Blocks 补的入边 opposite 名），不再有 "缺省 ⇒ 不过滤" 这个状态，
 * 也没有数字 spec-id 那套形态（DSL 只吃名字）。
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
			'onedev_ready(project | mapRef[, ...]) — wayfinder frontier：非终态（closedStates 配置，默认 ["Closed"]）+ 未指派 + 叶子工单（无 Sub Issues）+ （mapRef 给定时）属于该地图 + 无开放阻塞链。全部下推为单条 query（恒 1 请求，零 per-issue 跟单）。触发：wayfinder 地图推进——找可认领 ticket、查 ready frontier；mapRef 把前沿锚定到某张地图（如 "pi-onedev#84"），省略则按整项目扫描。关键契约（pi-onedev#72）：阻塞过滤恒开且由服务端执行——blockingLinkNames 默认 ["Blocked By"]（#97 给 Blocks 补的入边 opposite 名；写成 "Blocks" 是反向语义），不需要也不能关闭（[] 是 VALIDATION 错误），因此不存在 "忘传就不过滤" 的降级；实例没配该 link spec 时服务端会拒绝，工具报结构化错误点名叫缺哪个并指路 ~administration/settings/issue-links，绝不退回未过滤集合。方向性——仅入边阻塞，自己作为 source 阻塞别人不影响自身就绪。失败：结构化信封按 code 分支。',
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
			blockingLinkNames: Type.Optional(
				Type.Array(Type.String(), {
					description:
						'blocking link spec NAMES (directional: only the INCOMING side blocks). Default ["Blocked By"] — the opposite name #97 added to Blocks; "Blocks" itself is the OUTGOING side (wrong direction). The filter is ALWAYS applied server-side: there is no "disable" value ([] is a VALIDATION error), so an omitted parameter can never mean "unfiltered". If the instance has not configured this link spec the query is rejected and the tool returns a structured error naming the missing spec plus the ~administration/settings/issue-links pointer.',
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
		async execute(_id, params, signal) {
			return run(async () => {
				const cli = await makeClient(params.account, signal);
				const r = await readyOps.readyIssues(cli, {
					...(params.project ? { project: params.project } : {}),
					...(params.mapRef ? { mapRef: params.mapRef } : {}),
					...(params.blockingLinkNames ? { blockingLinkNames: params.blockingLinkNames } : {}),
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
