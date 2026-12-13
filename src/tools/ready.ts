/**
 * 工具注册：`onedev_frontier`（pi-onedev#45 从 `src/index.ts` 拆出；pi-onedev#214 由
 * `onedev_ready` **硬改名** —— `#204` resolution 13558 §4：命名统一 `onedev_<对象>`，
 * ready 是形容词、不是对象；旧名不留 alias，别名会造出第二条路径到同一意图。
 * 模块文件名保留 `ready.ts`（内部实现名，不是声明面），工具名与叶判决以
 * `src/tool-surface-map.ts` 的 `LEAF_TOOL_NAMES.frontier` 为唯一事实源。
 *
 * wayfinder 前沿查询：非终态 + 未指派 + 叶子 + （mapRef 给定时）属该地图 + 无开放阻塞链。
 * pi-onedev#221：`depth` 决定下潜层数（默认 1 = 兼容旧语义；`"all"` 递归到底），
 * 非递归时若锚点下还有容器票，载荷必须给 `nestedContainers` 而不是静默返回空集。
 * 自 pi-onedev#72 起阻塞轴也是**服务端谓词**且**恒开**：`blockingLinkNames` 默认
 * `["Blocked By"]`（#97 给 Blocks 补的入边 opposite 名），不再有 "缺省 ⇒ 不过滤" 这个状态，
 * 也没有数字 spec-id 那套形态（DSL 只吃名字）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as readyOps from "../ready.js";
import { assertParamFace } from "../runtime/param-face.js";
import { accountParam, verboseParam } from "../tool-params.js";
import { BASE_OUTPUT_PROPERTIES, makeClient, run, stateConfig } from "../tool-runtime.js";

/**
 * `onedev_frontier` 的**精确**输出 schema（决策 3A 的“写明具体字段”档）。
 *
 * 载荷键 = `ReadyResult`（`../ready.ts`）的**全部**顶层字段，逐字段加描述；`issues[]` 的
 * 行是 `IssueBrief`（`../types.ts`），列稳定的 7 个键，其余靠 `additionalProperties`。
 *
 * 🔴 行里**没有** `assignees`（pi-onedev#206 §1 / #201 回修 B3）：唯一事实源是字段面
 * `fields.Assignees`，行内镜像曾恒 `[]`（查询本身就是 `assignees is empty`）。
 * 非载荷出口（`{text}` 裸文本兜底 / vNext 错误信封）从基础信封**复用**，不另写一套：
 * 本工具的错误路径与其他工具同一个 `run()`，信封字段必须逐字相同。
 */
const READY_OUTPUT_SCHEMA = Type.Object(
	{
		...BASE_OUTPUT_PROPERTIES,
		project: Type.String({ description: "实际扫描的项目路径（完整 flat projectPath）" }),
		mapRef: Type.Union([Type.String(), Type.Null()], {
			description: "锚定的地图引用；null = 整项目扫描",
		}),
		checked: Type.Number({
			description: "服务端返回的前沿候选行数（下推后 = 命中行数；递归时逐层求和）",
		}),
		readyCount: Type.Number({ description: "ready 工单条数（= issues.length）" }),
		depth: Type.Union([Type.Number(), Type.Literal("all")], {
			description: '实际生效的下潜层数（默认 1；"all" = 递归到底）',
		}),
		containersScanned: Type.Number({ description: "实际下潜的容器票数（不含地图根）" }),
		nestedContainers: Type.Array(
			Type.Object(
				{
					project: Type.Union([Type.String(), Type.Null()]),
					number: Type.Number(),
					id: Type.Number(),
					title: Type.String(),
					state: Type.String(),
					urlHint: Type.String(),
				},
				{ additionalProperties: true, description: "深度/预算边界上的容器票（其下子票未扫描）" }
			),
			{
				description:
					'未扫描的嵌套容器（非空 ⇒ readyCount 不代表地图已空；传 depth:"all" 递归到底）',
			}
		),
		blockingLinkNames: Type.Array(Type.String(), {
			description:
				"实际生效的阻塞 link **名**（恒开启的服务端谓词；没有 `filter disabled` 这个状态）",
		}),
		note: Type.Union([Type.String(), Type.Null()], { description: "口径提醒；null = 无" }),
		issues: Type.Array(
			Type.Object(
				{
					project: Type.Union([Type.String(), Type.Null()]),
					id: Type.Number(),
					number: Type.Number(),
					title: Type.String(),
					state: Type.String(),
					submitDate: Type.Union([Type.String(), Type.Null()]),
					urlHint: Type.String(),
				},
				{ additionalProperties: true, description: "IssueBrief 行" }
			),
			{ description: "ready 工单 brief 行（按服务端返回顺序）" }
		),
	},
	{
		additionalProperties: true,
		description: "onedev_frontier 输出：前沿载荷 + 基础信封（text / status,code,message,hint）",
	}
);

export function registerFrontierTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_frontier: wayfinder frontier query
	// open + no unclosed blocking deps + unassigned
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_frontier",
		label: "OneDev Frontier",
		description:
			'onedev_frontier(project | mapRef[, ...]) — 探明 wayfinder 前沿：非终态（closedStates 配置，默认 ["Closed"]）+ 未指派 + 叶子工单（无 Sub Issues）+ （mapRef 给定时）属于该地图 + 无开放阻塞链。四条判据全部下推为服务端 query（零 per-issue 跟单）。depth 决定下潜层数（默认 1 = 只扫锚点直接子票；"all" = 递归到底，Sub Issues 是 1:N 层级树）：修前「地图→容器票→叶子票」两层结构会静默漏掉全部就绪叶子，现在非递归时若锚点下还有容器票，载荷必给 nestedContainers（带 ref/title/state）+ note，绝不返回看着像空图的空集。触发：wayfinder 地图推进——找可认领 ticket、查 ready frontier；mapRef 把前沿锚定到某张地图（如 "pi-onedev#84"），省略则按整项目扫描。关键契约（pi-onedev#72）：阻塞过滤恒开且由服务端执行——blockingLinkNames 默认 ["Blocked By"]（#97 给 Blocks 补的入边 opposite 名；写成 "Blocks" 是反向语义），不需要也不能关闭（[] 是 VALIDATION 错误），因此不存在 "忘传就不过滤" 的降级；实例没配该 link spec 时服务端会拒绝，工具报结构化错误点名叫缺哪个并指路 ~administration/settings/issue-links，绝不退回未过滤集合。方向性——仅入边阻塞，自己作为 source 阻塞别人不影响自身就绪。失败：结构化信封按 code 分支。',
		promptSnippet: "OneDev frontier: open+unassigned+unblocked ready issues",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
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
			depth: Type.Optional(
				Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("all")], {
					description:
						'扫描层数（相对 mapRef 锚点）。省略 = 1（只扫地图直接子票，修前语义）；数字 = 层数；"all" = 递归到底（容器预算 MAX_FRONTIER_CONTAINERS，超限回 nestedContainers + budgetExhausted 提示）。Sub Issues 是 1:N ⇒ 同一张票不能同时挂两级，嵌套容器只能靠本参数递归或重挂。',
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
		outputSchema: READY_OUTPUT_SCHEMA,
		async execute(_id, params, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：单动作叶 —— 未知键一律零 HTTP VALIDATION。
				assertParamFace("onedev_frontier", params);
				const cli = await makeClient(params.account, signal);
				const r = await readyOps.readyIssues(cli, {
					...(params.project ? { project: params.project } : {}),
					...(params.mapRef ? { mapRef: params.mapRef } : {}),
					...(params.depth !== undefined ? { depth: params.depth } : {}),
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
