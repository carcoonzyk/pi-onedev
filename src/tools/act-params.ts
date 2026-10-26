/**
 * `onedev_act` 的**参数 schema**（从 `src/tools/act.ts` 拆出：动作面长到会把派发逻辑淹掉）。
 *
 * 聚合工具的代价是"一个大 schema 服务多个动作"，所以每个参数都必须**点名归属动作**，
 * 否则调用方（LLM）无法判断该给哪个。这里的 description 就是那条唯一指引。
 */

import { Type } from "typebox";

import { StringEnum, accountParam, projectScopeParam } from "../tool-params.js";

/** 动作枚举（工具描述与派发 switch 的单一真相源顺序）。 */
export const ACT_ACTIONS = [
	"claim",
	"link",
	"pulls",
	"builds",
	"iterations",
	"projects",
	"search",
	"context",
	"attachment",
	"audit",
	"worklog",
	"schema",
] as const;

/**
 * 派发面的**手写静态类型**。
 *
 * 为何不写 `Static<typeof ACT_PARAMETERS>`：本仓 TS 版本上，这个 30+ 属性、掺多个
 * 字符串 literal union 的对象会让 `Static` 退化（`action` ← `never`、
 * `schemaAction` ← `undefined`），于是 `switch` 的每一分支都被推成"不可能的比较"。
 * 运行时校验仍然由注册面的 typebox schema 负责（golden 守卫钉住 schema 本体），
 * 这里只补上编译器看不懂的那一层——**两边描述的是同一组字段**。
 */
export interface ActParams {
	action: (typeof ACT_ACTIONS)[number];
	contextAction?: "whoami" | "health" | "config";
	account?: string;
	project?: string;
	ref?: string;
	user?: string;
	/** #156: `claim` 认领成功后切到 config `states.inProgress`。 */
	start?: boolean;
	linkAction?: "add" | "list" | "remove";
	source?: string;
	target?: string;
	specId?: number;
	linkId?: number;
	relation?: "blocked_by" | "blocking";
	view?: "blocked_by" | "blocking" | "all";
	pullId?: number;
	buildId?: number;
	buildLogs?: boolean;
	iterationId?: number;
	iterationAction?: "list" | "get" | "schedule" | "unschedule";
	iterationIds?: number[];
	name?: string;
	description?: string;
	query?: string;
	limit?: number;
	offset?: number;
	attachmentPath?: string;
	attachmentName?: string;
	auditOrder?: "asc" | "desc";
	worklogAction?: "list" | "log" | "estimate";
	minutes?: number;
	note?: string;
	schemaAction?: "fields" | "links" | "query" | "commit-rules" | "issue-settings" | "all";
	branch?: string;
	maxChars?: number;
}

export const ACT_PARAMETERS = Type.Object({
	action: StringEnum([...ACT_ACTIONS], {
		description: `Act action: ${ACT_ACTIONS.join(" | ")}`,
	}),
	contextAction: Type.Optional(
		StringEnum(["whoami", "health", "config"], {
			description: "context: 子动作 whoami | health | config",
		})
	),
	account: accountParam(),
	project: projectScopeParam(),
	ref: Type.Optional(Type.String({ description: "工单/项目引用" })),
	// claim 参数
	user: Type.Optional(Type.String({ description: "claim: 指定认领者用户名 (默认当前登录账号)" })),
	start: Type.Optional(
		Type.Boolean({
			description:
				"claim: 认领成功后把票切到 config states.inProgress（如 In Progress）。失败分离：认领成功 + 流转失败 ⇒ claimed:true + stateWarning（不把整个 claim 判失败）；未配置 states.inProgress ⇒ 零 HTTP VALIDATION",
		})
	),
	// link 参数
	linkAction: Type.Optional(
		StringEnum(["add", "list", "remove"], { description: "link: 子动作 add | list | remove" })
	),
	source: Type.Optional(Type.String({ description: "link add: source 工单引用 (阻塞者/父侧)" })),
	target: Type.Optional(Type.String({ description: "link add: target 工单引用 (被阻塞者/子侧)" })),
	specId: Type.Optional(
		Type.Number({
			description: "link add: 旧形态 specId (1=Sub, 2=Related, 3=Blocks)。语义化优先，见 relation",
			default: 1,
		})
	),
	linkId: Type.Optional(Type.Number({ description: "link remove: 关系链接 ID" })),
	relation: Type.Optional(
		StringEnum(["blocked_by", "blocking"], {
			description:
				'link add/remove: 语义化依赖关系，调用方不再面对 specId。subject=source、peer=target；"blocked_by"=我被 target 阻塞（换算成 source=target/target=source），"blocking"=我阻塞 target。内部恒用 Blocks(specId 3)',
		})
	),
	view: Type.Optional(
		StringEnum(["blocked_by", "blocking", "all"], {
			description:
				"link list: 依赖视角（默认 all）。blocked_by=别人阻塞我（入边），blocking=我阻塞别人（出边）；每条边带 direction/peerRef/peerState/open。方向由 sourceId 本地判定，不靠 specId",
		})
	),
	// PR 参数
	pullId: Type.Optional(Type.Number({ description: "pulls get: PR ID" })),
	// 构建参数
	buildId: Type.Optional(Type.Number({ description: "builds get/logs: 构建 ID" })),
	buildLogs: Type.Optional(
		Type.Boolean({ description: "builds: 是否抓取构建日志流 (默认 false)" })
	),
	// 迭代参数
	iterationId: Type.Optional(Type.Number({ description: "iterations get: 迭代 ID" })),
	iterationAction: Type.Optional(
		StringEnum(["list", "get", "schedule", "unschedule"], {
			description:
				"iterations: 子动作 list(工单所属迭代) | get(按 iterationId) | schedule(排期，需 ref+iterationIds) | unschedule(清空，需 ref)",
		})
	),
	iterationIds: Type.Optional(
		Type.Array(Type.Number(), {
			description: "iterations schedule: 迭代 id 数组（服务端实体体就是 List<Long> 本体）",
		})
	),
	// 项目参数
	name: Type.Optional(Type.String({ description: "projects create: 项目名称" })),
	description: Type.Optional(Type.String({ description: "projects create: 项目描述" })),
	// 搜索与通用查询
	query: Type.Optional(Type.String({ description: "search/pulls/builds: 查询语法过滤字符串" })),
	limit: Type.Optional(Type.Number({ description: "列表查询最大条数 (默认 50)", default: 50 })),
	offset: Type.Optional(
		Type.Number({ description: "audit: 0-based 窗口起点（作用在排序之后）", default: 0 })
	),
	// 附件参数（#64）
	attachmentPath: Type.Optional(
		Type.String({ description: "attachment: 本机文件路径（本工具不做远程抓取；上限 64MB）" })
	),
	attachmentName: Type.Optional(
		Type.String({
			description: "attachment: 覆盖上传名（默认 basename；不得含 / \\ .. 与控制字符）",
		})
	),
	// 审计参数（#64）
	auditOrder: Type.Optional(
		StringEnum(["asc", "desc"], {
			description: 'audit: "asc"(默认，最早在前) | "desc"(最新在前)',
		})
	),
	// 工时参数（#65）
	worklogAction: Type.Optional(
		StringEnum(["list", "log", "estimate"], {
			description:
				"worklog: 子动作 list(读消耗流水) | log(填一条消耗，需 minutes) | estimate(覆写预估工时，需 minutes；0=清空)",
		})
	),
	minutes: Type.Optional(
		Type.Number({
			description: "worklog: 分钟数（log 需 >0，estimate 允许 0=清空；单位是分钟不是小时）",
		})
	),
	note: Type.Optional(Type.String({ description: "worklog log: 工时备注（<=1000 字符）" })),
	// 契约自省参数（#73）
	schemaAction: Type.Optional(
		StringEnum(["fields", "links", "query", "commit-rules", "issue-settings", "all"], {
			description:
				"schema: 子动作 fields(合法字段+枚举池) | links(链接名) | query(查询 DSL 语法) | commit-rules(提交信息规范，需 project+branch) | issue-settings(管理员视图) | all(能力矩阵)",
		})
	),
	branch: Type.Optional(
		Type.String({
			description: "schema commit-rules: 目标分支名（项目 wire 不暴露默认分支，须显式给）",
		})
	),
	maxChars: Type.Optional(
		Type.Number({
			description: "schema query: 回吐字符上限（默认 4000，上限 20000）",
			default: 4000,
		})
	),
});
