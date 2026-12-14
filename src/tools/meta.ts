/**
 * 工具注册：`onedev_meta`（pi-onedev#214 —— `onedev_act` 五面拆出之一）。
 *
 * 叶 = meta（2 槽 = `context` / `schema`）：环境自检（whoami / health / config）与
 * 契约自省（字段池 / link spec / 查询 DSL / 提交规范 / 管理员视图）。
 *
 * 独立成叶的举证（`#210` resolution 13559，按 `#204` 的负举证规则两条同时成立）：
 *  1. **不同信封**：被查对象是会话与环境，失败面是鉴权 / 配置 / 版本，不是资源查询的
 *     404 / 分页 / 过滤；
 *  2. **收益 > 代价**：独立后 `onedev_plan` 不再混入元会话面，24 槽映射无孤儿。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { OneDevError } from "../client.js";
import * as contextOps from "../context.js";
import { assertParamFace } from "../runtime/param-face.js";
import * as schemaRulesOps from "../schema-rules.js";
import * as schemaOps from "../schema.js";
import { StringEnum, accountParam, projectScopeParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run } from "../tool-runtime.js";

/** 本叶合法 action（schema 枚举、描述、运行期守卫的**单一真相源**）。 */
const META_ACTIONS = ["context", "schema"] as const;

/** 派发面的手写静态类型（与 `plan.ts` 同一理由）。 */
interface MetaParams {
	action: (typeof META_ACTIONS)[number];
	account?: string;
	project?: string;
	contextAction?: "whoami" | "health" | "config";
	schemaAction?: "fields" | "links" | "query" | "commit-rules" | "issue-settings" | "all";
	branch?: string;
	maxChars?: number;
}

/** SAFETY: 入参由宿主按注册面 schema 校验；此处只做一次收窄（运行期另有 action 守卫）。 */
function asMetaParams(params: unknown): MetaParams {
	return params as MetaParams;
}

function json(payload: unknown): string {
	return JSON.stringify(payload, null, 2);
}

export function registerMetaTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_meta",
		label: "OneDev Meta",
		description: `onedev_meta(action[, ...]) — OneDev 环境自检与契约自省：诊断身份、配置面与字段池。action: ${META_ACTIONS.join(" | ")}。特性：① context 会话与环境（whoami 身份 / health 连通性 / config 配置面），失败面是鉴权与配置；② schema 契约自省（fields 字段池 / links 链接名 / query 查询 DSL / commit-rules 提交规范 / issue-settings 管理员视图 / all 能力矩阵），矩阵里 403≠404 分别结论。触发：开工前探明身份与配置、字段池与查询语法自省。失败：结构化信封按 code 分支。`,
		promptSnippet: "OneDev meta: context (whoami/health/config) + schema introspection",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
		parameters: Type.Object({
			action: StringEnum([...META_ACTIONS], {
				description: `Meta action: ${META_ACTIONS.join(" | ")}`,
			}),
			account: accountParam(),
			project: projectScopeParam(),
			contextAction: Type.Optional(
				StringEnum(["whoami", "health", "config"], {
					description: "context: 子动作 whoami | health | config",
				})
			),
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
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, rawParams, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：未知键 / 兄弟 action 独有的键 ⇒ 零 HTTP VALIDATION。
				// 判据只读键名，故在**收窄之前**看宿主给的原始 params（收窄后的手写类型没有下标签名）。
				assertParamFace("onedev_meta", rawParams as Record<string, unknown>);
				const params = asMetaParams(rawParams);
				// 判据在 makeClient **之前**：被拒的调用一个请求都不发，且点名合法 action。
				if (!(META_ACTIONS as readonly string[]).includes(params.action)) {
					throw new OneDevError(
						`未知 action=${String(params.action)}（合法：${META_ACTIONS.join(" | ")}，未发出任何请求）`,
						undefined,
						true,
						{ code: "VALIDATION" }
					);
				}
				const cli = await makeClient(params.account, signal);
				switch (params.action) {
					case "context": {
						const sub = (params.contextAction as string | undefined) ?? "whoami";
						if (sub === "config") return json(contextOps.configReport(params.account));
						if (sub === "health") return json(await contextOps.health(cli));
						return json(await contextOps.whoami(cli));
					}
					case "schema": {
						const sub = params.schemaAction ?? "all";
						if (sub === "fields") return json(await schemaOps.schemaFields(cli));
						if (sub === "links") return json(await schemaOps.schemaLinks(cli));
						if (sub === "query")
							return json(await schemaRulesOps.schemaQuery(cli, { maxChars: params.maxChars }));
						if (sub === "issue-settings")
							return json(await schemaRulesOps.schemaIssueSettings(cli));
						if (sub === "commit-rules") {
							if (!params.project) return "error: schema commit-rules requires project";
							if (!params.branch) return "error: schema commit-rules requires branch";
							return json(
								await schemaRulesOps.schemaCommitRules(cli, {
									project: params.project,
									branch: params.branch,
								})
							);
						}
						return json(
							await schemaRulesOps.schemaAll(cli, {
								project: params.project,
								branch: params.branch,
								maxChars: params.maxChars,
							})
						);
					}
					default:
						// 运行期兜底：枚举与 switch 漂移时出口仍是**信封**（不是裸字符串）。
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
