/**
 * 工具注册：`onedev_plan`（pi-onedev#214 —— `onedev_act` 五面拆出之一）。
 *
 * 叶 = plan（4 槽 = `iterations` / `projects` / `worklog` / `audit`）：**同实体 + 同权限模型**
 * 的规划族（`#204` §2 的切分判据修正版：同实体的读写差异算同族 —— `iterations` 的
 * list/schedule 同叶）。四者共享"项目层级 + 工单引用解析"这一条运行上下文与同一族
 * 失败信封（VALIDATION / NOT_FOUND / UPSTREAM / CONFLICT），故合为一叶而不是四叶。
 *
 * 本叶保留 `action` 开关（4 槽不是单动作叶）；参数逐个沿用旧聚合工具的描述，**不改名**——
 * 迁移只搬家，不改语义（`#213` 的同一纪律）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as auditOps from "../audit.js";
import { type InstanceCapability, withCapability } from "../capability.js";
import { OneDevError } from "../client.js";
import * as iterationsOps from "../iterations.js";
import * as projectsOps from "../projects.js";
import { assertParamFace } from "../runtime/param-face.js";
import { StringEnum, accountParam, projectScopeParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run } from "../tool-runtime.js";
import * as worklogOps from "../worklog.js";

/** 本叶合法 action（schema 枚举、描述、运行期守卫的**单一真相源**）。 */
const PLAN_ACTIONS = ["iterations", "projects", "worklog", "audit"] as const;

/**
 * 派发面的**手写静态类型**（与 `act-params.ts` 同一理由：typebox 的 `Static` 在大对象 +
 * 多个 literal union 上会退化，运行时校验仍由注册面 schema 负责）。
 */
interface PlanParams {
	action: (typeof PLAN_ACTIONS)[number];
	account?: string;
	project?: string;
	ref?: string;
	iterationId?: number;
	iterationAction?: "list" | "get" | "schedule" | "unschedule";
	iterationIds?: number[];
	name?: string;
	description?: string;
	limit?: number;
	offset?: number;
	auditOrder?: "asc" | "desc";
	worklogAction?: "list" | "log" | "estimate";
	minutes?: number;
	note?: string;
}

/** SAFETY: 入参由宿主按注册面 schema 校验；此处只做一次收窄（运行期另有 action 守卫）。 */
function asPlanParams(params: unknown): PlanParams {
	return params as PlanParams;
}

/** 工时面可归因的能力缺口（订阅 / 项目时间跟踪开关）。 */
const WORK_CAPABILITIES: readonly InstanceCapability[] = ["subscription", "project-time-tracking"];

/** 排期端点只有权限闸门，没有"能力"闸门 ⇒ 406 一律按参数错误处理。 */
const NO_CAPABILITIES: readonly InstanceCapability[] = [];

function json(payload: unknown): string {
	return JSON.stringify(payload, null, 2);
}

export function registerPlanTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_plan",
		label: "OneDev Plan",
		description: `onedev_plan(action[, ...]) — OneDev 规划与流水面：查询迭代排期、工时消耗与变更审计。action: ${PLAN_ACTIONS.join(" | ")}。特性：① iterations 看板迭代周期与进度 + **工单排期**（list 工单所属迭代 / get 按 id / schedule 需 ref+iterationIds / unschedule 清空）；② projects 查找项目、取 cloneUrl 或创建项目；③ worklog 工时（list 读消耗流水 / log 填一条消耗 / estimate 覆写预估，406 能力缺口与 403 无权限分别结论）；④ audit 变更审计时间线（按时间归一成 kind/summary，正文类变更只报字符数）。失败：结构化信封按 code 分支。`,
		promptSnippet: "OneDev plan: iterations/projects/worklog/audit",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
		parameters: Type.Object({
			action: StringEnum([...PLAN_ACTIONS], {
				description: `Plan action: ${PLAN_ACTIONS.join(" | ")}`,
			}),
			account: accountParam(),
			project: projectScopeParam(),
			ref: Type.Optional(Type.String({ description: "工单引用" })),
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
			limit: Type.Optional(Type.Number({ description: "列表查询最大条数 (默认 50)", default: 50 })),
			offset: Type.Optional(
				Type.Number({ description: "audit: 0-based 窗口起点（作用在排序之后）", default: 0 })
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
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, rawParams, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：未知键 / 兄弟 action 独有的键 ⇒ 零 HTTP VALIDATION。
				// 判据只读键名，故在**收窄之前**看宿主给的原始 params（收窄后的手写类型没有下标签名）。
				assertParamFace("onedev_plan", rawParams as Record<string, unknown>);
				const params = asPlanParams(rawParams);
				// 判据在 makeClient **之前**：被拒的调用一个请求都不发，且点名合法 action（不是静默忽略）。
				if (!(PLAN_ACTIONS as readonly string[]).includes(params.action)) {
					throw new OneDevError(
						`未知 action=${String(params.action)}（合法：${PLAN_ACTIONS.join(" | ")}，未发出任何请求）`,
						undefined,
						true,
						{ code: "VALIDATION" }
					);
				}
				const cli = await makeClient(params.account, signal);
				switch (params.action) {
					case "iterations": {
						// 无 `iterationAction` 时的默认子动作：有 `ref` ⇒ 工单所属迭代列表；
						// 只给 `project` ⇒ 项目级迭代列表（issue-tracker.md 承诺的 "iterations: 列表"）。
						const sub =
							params.iterationAction ??
							(params.ref ? "list" : params.project ? "project-list" : "get");
						if (sub === "get") {
							if (params.iterationId === undefined)
								return "error: iterations get requires iterationId";
							const r = await iterationsOps.getIteration(cli, params.iterationId);
							return json(iterationsOps.briefIteration(r));
						}
						if (sub === "list") {
							if (!params.ref) return "error: iterations list requires ref";
							return json(
								await iterationsOps.listIssueIterations(cli, {
									ref: params.ref,
									defaultProject: params.project,
								})
							);
						}
						if (sub === "schedule") {
							if (!params.ref) return "error: iterations schedule requires ref";
							if (!params.iterationIds || params.iterationIds.length === 0)
								return json({
									status: "error",
									code: "VALIDATION",
									message: "iterations schedule 需要非空 iterationIds",
									hint: '要清空所属迭代请用 iterationAction:"unschedule"（服务端语义是发空数组）',
								});
							return json(
								await withCapability(
									() =>
										iterationsOps.setIssueIterations(cli, {
											ref: params.ref as string,
											iterationIds: params.iterationIds as number[],
											defaultProject: params.project,
										}),
									NO_CAPABILITIES
								)
							);
						}
						if (sub === "unschedule") {
							if (!params.ref) return "error: iterations unschedule requires ref";
							return json(
								await withCapability(
									() =>
										iterationsOps.setIssueIterations(cli, {
											ref: params.ref as string,
											iterationIds: [],
											defaultProject: params.project,
										}),
									NO_CAPABILITIES
								)
							);
						}
						// 项目级迭代列表（原有只读面）
						if (!params.project) return "error: iterations list requires project";
						return json(
							await iterationsOps.listIterations(cli, {
								project: params.project,
								limit: params.limit,
							})
						);
					}
					case "projects": {
						if (params.name) {
							return json(
								await projectsOps.createProject(cli, {
									name: params.name,
									description: params.description,
								})
							);
						}
						if (params.ref) {
							return json(await projectsOps.getProject(cli, params.ref));
						}
						return json(await projectsOps.listProjects(cli, { limit: params.limit }));
					}
					case "worklog": {
						const sub = params.worklogAction ?? "list";
						if (!params.ref) return `error: worklog ${sub} requires ref`;
						if (sub === "list") {
							return json(
								await worklogOps.listIssueWorks(cli, {
									ref: params.ref,
									defaultProject: params.project,
								})
							);
						}
						if (sub === "log") {
							if (params.minutes === undefined) return "error: worklog log requires minutes";
							return json(
								await withCapability(
									() =>
										worklogOps.logIssueWork(cli, {
											ref: params.ref as string,
											minutes: params.minutes as number,
											note: params.note,
											defaultProject: params.project,
										}),
									WORK_CAPABILITIES
								)
							);
						}
						if (sub === "estimate") {
							if (params.minutes === undefined) return "error: worklog estimate requires minutes";
							return json(
								await withCapability(
									() =>
										worklogOps.setOwnEstimatedTime(cli, {
											ref: params.ref as string,
											minutes: params.minutes as number,
											defaultProject: params.project,
										}),
									WORK_CAPABILITIES
								)
							);
						}
						return `unknown worklogAction: ${String(sub)}`;
					}
					case "audit": {
						if (!params.ref) return "error: audit requires ref";
						return json(
							await auditOps.listIssueChanges(cli, {
								ref: params.ref,
								defaultProject: params.project,
								order: params.auditOrder,
								limit: params.limit,
								offset: params.offset,
							})
						);
					}
					default:
						// 运行期兜底：`PLAN_ACTIONS`（schema 枚举的真相源）与 switch 分支漂移时，
						// 出口仍必须是**信封**（裸字符串会让调用方去 parse prose 才能分支）。
						throw new OneDevError(
							`action=${String(params.action)} 已在 schema 声明但派发未接线（插件缺陷）`,
							undefined,
							true,
							{ code: "VALIDATION", hint: "这是接线缺陷：action 枚举已声明、派发缺失，请立票修" }
						);
				}
			});
		},
	});
}
