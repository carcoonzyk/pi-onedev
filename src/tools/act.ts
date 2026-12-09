/**
 * 工具注册：`onedev_act`（Tier-2 统一聚合工具）。
 * 聚合次要/运维型动作：
 *   - claim: 认领工单（防竞争：写前复查 + 写后回读校验）
 *   - link: 关系网添加/移除/列表（Spec 2 Related / Spec 3 Blocks 等）
 *   - pulls: PR 列表与详情
 *   - builds: CI 构建状态与日志流抓取
 *   - iterations: 看板迭代周期与进度；**工单排期**（#65）
 *   - projects: 查找项目、获取 cloneUrl 或创建项目
 *   - search: 复杂 DSL 语法搜索
 *   - attachment: **二进制证据上传**（#64，octet-stream 原始字节）
 *   - audit: **变更审计时间线**（#64，`GET /issues/{id}/changes` 归一）
 *   - worklog: **工时面**（#65，消耗流水 / 预估工时）
 *   - schema: **契约自省**（#73，字段池 / 链接名 / 查询 DSL / 提交规范 / 管理员视图）
 *
 * 参数 schema 在 ./act-params.ts（动作面太长，留在派发文件里会淹没 switch）。
 * 能力闸门（406）与权限闸门（403/404）的区分在 ../capability.ts——写操作只把
 * **可归因的能力缺口**降级成 `{ok:false, diagnosis:"unavailable"}`，其余异常照常
 * 走结构化错误信封。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import * as assigneesOps from "../assignees.js";
import * as attachmentsOps from "../attachments.js";
import * as auditOps from "../audit.js";
import * as buildsOps from "../builds.js";
import { type InstanceCapability, withCapability } from "../capability.js";
import { OneDevError } from "../client.js";
import * as contextOps from "../context.js";
import { resolveStartState } from "../issues/state-target.js";
import * as iterationsOps from "../iterations.js";
import * as linksOps from "../links.js";
import * as projectsOps from "../projects.js";
import * as pullsOps from "../pulls.js";
import * as schemaRulesOps from "../schema-rules.js";
import * as schemaOps from "../schema.js";
import * as searchOps from "../search.js";
import { run } from "../tool-runtime.js";
import { BASE_OUTPUT_SCHEMA, makeClient, stateConfig } from "../tool-runtime.js";
import * as worklogOps from "../worklog.js";
import { ACT_ACTIONS, ACT_PARAMETERS, type ActParams } from "./act-params.js";

/**
 * 参数面静态类型的**唯一桥接点**。
 *
 * SAFETY: typebox 的 `Static<typeof ACT_PARAMETERS>` 在本 TS 版本上会退化（大对象 +
 * 多个 literal union ⇒ 部分属性塔成 never/undefined），故静态面由手写的 `ActParams`
 * 承担。两者描述同一组字段：运行时校验/发现面由注册面 schema 负责，
 * `test/guards/tool-surface-golden.guard.test.ts` 钉住 schema 本身。
 */
function asActParams(params: unknown): ActParams {
	return params as ActParams;
}

/** 工时面可归因的能力缺口（订阅 / 项目时间跟踪开关）。 */
const WORK_CAPABILITIES: readonly InstanceCapability[] = ["subscription", "project-time-tracking"];

/** 排期端点只有权限闸门，没有"能力"闸门 ⇒ 406 一律按参数错误处理。 */
const NO_CAPABILITIES: readonly InstanceCapability[] = [];

function json(payload: unknown): string {
	return JSON.stringify(payload, null, 2);
}

export function registerActTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_act",
		label: "OneDev Act",
		description: `onedev_act(action[, ...]) — OneDev 统一运维与平台操作。action: ${ACT_ACTIONS.join(" | ")}。特性：① claim 认领（防竞争：写前复查 + 写后回读）+ 可选 start:true 认领成功后切到 config states.inProgress（失败分离：claimed:true + stateWarning）；② attachment 上传二进制证据（octet-stream 原始字节，回可引用的相对 URL + markdown 片段）；③ audit 读变更审计时间线（按时间归一成 kind/summary，正文类变更只报字符数）；④ worklog 填工时（list/log/estimate，406 能力缺口与 403 无权限分别结论）；⑤ schema 契约自省（fields/links/query/commit-rules/issue-settings/all，矩阵里 403≠404）；⑥ link 语义化依赖（list 用 view: blocked_by|blocking|all，每条边带 direction/peerRef/peerState/open；add/remove 用 relation 换算 source=blocker/target=blocked，旧 specId 形态保留；source===target 自环拒绝）。`,
		promptSnippet:
			"OneDev secondary action aggregator (claim/link/pulls/builds/iterations/projects/search/context/attachment/audit/worklog/schema)",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
		parameters: ACT_PARAMETERS,
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, rawParams, signal) {
			return run(async () => {
				const params = asActParams(rawParams);
				// #156：参数只在其作用动作上有意义——静默忽略会让调用方以为生效了（零 HTTP 即报错）。
				if (params.action !== "claim" && params.start !== undefined)
					throw new OneDevError(
						`start 只用于 action=claim（当前 action=${String(params.action)}，未发出任何请求）`,
						undefined,
						true,
						{
							code: "VALIDATION",
							hint: '要把票切到进行中请用 onedev_act({action:"claim", ref, start:true})',
						}
					);
				const cli = await makeClient(params.account, signal);
				switch (params.action) {
					case "claim": {
						if (!params.ref) return "error: action=claim requires ref";
						// #156：start 的目标态**只从 config 来**（`states.inProgress`，不硬编码 In Progress）。
						// 未配置 ⇒ 零 HTTP VALIDATION（不猜默认名，也不静默无操作）。
						const startState = params.start === true ? resolveStartState(stateConfig()) : undefined;
						const r = await assigneesOps.claimIssue(cli, {
							ref: params.ref,
							user: params.user,
							defaultProject: params.project,
							...(startState !== undefined ? { startState } : {}),
						});
						return json(r);
					}
					case "link": {
						const sub = params.linkAction ?? "add";
						if (sub === "add") {
							if (!params.source || !params.target) {
								return "error: link add requires source + target";
							}
							const r = await linksOps.addLink(cli, {
								source: params.source,
								target: params.target,
								...(params.relation ? { relation: params.relation } : {}),
								specId: params.specId,
								defaultProject: params.project,
							});
							return json(r);
						}
						if (sub === "list") {
							if (!params.ref) return "error: link list requires ref";
							const r = await linksOps.listLinks(cli, {
								ref: params.ref,
								defaultProject: params.project,
								...(params.view ? { view: params.view } : {}),
							});
							return json(r);
						}
						if (sub === "remove") {
							if (params.linkId) {
								await linksOps.removeLink(cli, params.linkId);
								return json({ success: true, removedLinkId: params.linkId });
							}
							// #91：语义化删除（relation + 对端），不必先 list 记 linkId。
							if (params.relation) {
								if (!params.ref || !params.target)
									return "error: link remove with relation requires ref + target（ref=主体，target=对端）";
								const r = await linksOps.removeLinkByRelation(cli, {
									ref: params.ref,
									target: params.target,
									relation: params.relation,
									defaultProject: params.project,
								});
								return json(r);
							}
							return "error: link remove requires linkId，或 relation + ref + target";
						}
						return `unknown linkAction: ${String(sub)}`;
					}
					case "pulls": {
						if (params.pullId !== undefined) {
							const r = await pullsOps.getPull(cli, params.pullId);
							return json(r);
						}
						// `#112`：列表类响应统一带 {returned, truncated, nextOffset}（单一真相：list-envelope.ts）。
						const r = await pullsOps.listPulls(cli, {
							query: params.query,
							limit: params.limit,
						});
						return json(r);
					}
					case "builds": {
						if (params.buildId !== undefined) {
							if (params.buildLogs) {
								const r = await buildsOps.getBuildLogs(cli, params.buildId);
								return json(r);
							}
							const r = await buildsOps.getBuild(cli, params.buildId);
							return json(r);
						}
						const r = await buildsOps.listBuilds(cli, {
							query: params.query,
							limit: params.limit,
						});
						return json(r);
					}
					case "iterations": {
						// 无 `iterationAction` 时的默认子动作（pi-onedev#112 一并打通）：
						// 有 `ref` ⇒ 工单所属迭代列表；只给 `project` ⇒ **项目级**迭代列表
						// （issue-tracker.md 早已承诺“iterations: 列表（query/limit）”，但此前
						//  `project` 一路被 `get` 抢先吃掉，恒报 “requires iterationId”——于是
						//  项目级列表**没有任何工具可达路径**，列表完整性这一面也就无法验收）。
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
							const r = await iterationsOps.listIssueIterations(cli, {
								ref: params.ref,
								defaultProject: params.project,
							});
							return json(r);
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
							const r = await withCapability(
								() =>
									iterationsOps.setIssueIterations(cli, {
										ref: params.ref as string,
										iterationIds: params.iterationIds as number[],
										defaultProject: params.project,
									}),
								NO_CAPABILITIES
							);
							return json(r);
						}
						if (sub === "unschedule") {
							if (!params.ref) return "error: iterations unschedule requires ref";
							const r = await withCapability(
								() =>
									iterationsOps.setIssueIterations(cli, {
										ref: params.ref as string,
										iterationIds: [],
										defaultProject: params.project,
									}),
								NO_CAPABILITIES
							);
							return json(r);
						}
						// 项目级迭代列表（原有只读面）
						if (!params.project) return "error: iterations list requires project";
						const r = await iterationsOps.listIterations(cli, {
							project: params.project,
							limit: params.limit,
						});
						return json(r);
					}
					case "attachment": {
						if (!params.ref) return "error: attachment requires ref";
						if (!params.attachmentPath) return "error: attachment requires attachmentPath";
						const r = await attachmentsOps.uploadIssueAttachment(cli, {
							ref: params.ref,
							filePath: params.attachmentPath,
							name: params.attachmentName,
							defaultProject: params.project,
						});
						return json(r);
					}
					case "audit": {
						if (!params.ref) return "error: audit requires ref";
						const r = await auditOps.listIssueChanges(cli, {
							ref: params.ref,
							defaultProject: params.project,
							order: params.auditOrder,
							limit: params.limit,
							offset: params.offset,
						});
						return json(r);
					}
					case "worklog": {
						const sub = params.worklogAction ?? "list";
						if (!params.ref) return `error: worklog ${sub} requires ref`;
						if (sub === "list") {
							const r = await worklogOps.listIssueWorks(cli, {
								ref: params.ref,
								defaultProject: params.project,
							});
							return json(r);
						}
						if (sub === "log") {
							if (params.minutes === undefined) return "error: worklog log requires minutes";
							const r = await withCapability(
								() =>
									worklogOps.logIssueWork(cli, {
										ref: params.ref as string,
										minutes: params.minutes as number,
										note: params.note,
										defaultProject: params.project,
									}),
								WORK_CAPABILITIES
							);
							return json(r);
						}
						if (sub === "estimate") {
							if (params.minutes === undefined) return "error: worklog estimate requires minutes";
							const r = await withCapability(
								() =>
									worklogOps.setOwnEstimatedTime(cli, {
										ref: params.ref as string,
										minutes: params.minutes as number,
										defaultProject: params.project,
									}),
								WORK_CAPABILITIES
							);
							return json(r);
						}
						return `unknown worklogAction: ${String(sub)}`;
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
					case "context": {
						const sub = (params.contextAction as string | undefined) ?? "whoami";
						if (sub === "config") return json(contextOps.configReport(params.account));
						if (sub === "health") return json(await contextOps.health(cli));
						return json(await contextOps.whoami(cli));
					}
					case "projects": {
						if (params.name) {
							const r = await projectsOps.createProject(cli, {
								name: params.name,
								description: params.description,
							});
							return json(r);
						}
						if (params.ref) {
							const r = await projectsOps.getProject(cli, params.ref);
							return json(r);
						}
						const r = await projectsOps.listProjects(cli, { limit: params.limit });
						return json(r);
					}
					case "search": {
						if (!params.query) return "error: action=search requires query";
						const r = await searchOps.searchIssues(cli, {
							q: params.query,
							project: params.project,
							limit: params.limit,
						});
						return json(r);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
