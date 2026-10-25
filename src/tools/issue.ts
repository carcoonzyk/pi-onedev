/**
 * 工具注册：`onedev_issue`（Tier-1 核心中枢，子母工单一等公民）。
 * 整合 create/get/update/close/reopen/list，原生支持：
 *   - parentRef：创建时直挂父工单（自动建立 Spec 1 Sub Issues 关联）；
 *   - subIssues：创建时一键批量派生挂载子单；
 *   - tree: true：读取时全景展开子母工单状态与树状完成度；
 *   - Map Guard：内置守护防止服务端工作流自动连带关闭父地图。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { briefIssue } from "../format.js";
import { briefGlobalIssues } from "../issues/brief.js";
import { createIssue } from "../issues/create.js";
import { listIssuesDetailed } from "../issues/query.js";
import { getIssue, issueOpBrief } from "../issues/read.js";
import { closeIssue, reopenIssue, stateCandidateNames } from "../issues/transition.js";
import { updateIssue } from "../issues/update.js";
import { addLink, listLinks } from "../links.js";
import * as projectsOps from "../projects.js";
import { StringEnum, accountParam, verboseParam } from "../tool-params.js";
import { makeClient, run, stateConfig } from "../tool-runtime.js";
import type { Issue } from "../types.js";

export function registerIssueTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_issue",
		label: "OneDev Issue",
		description:
			"onedev_issue(action[, ...]) — OneDev 工单生命周期与子母工单中枢。action: get | create | update | close | reopen | list。特性：① create 支持 parentRef 直挂父工单或 subIssues 批量派生；② get 支持 tree:true 提取子任务树；③ close 支持单个 ref 或批量 refs 并内置 Map Guard 守护。",
		promptSnippet: "OneDev issue lifecycle & sub-issues tree management",
		parameters: Type.Object({
			action: StringEnum(["get", "create", "update", "close", "reopen", "list"], {
				description: "Issue action: get | create | update | close | reopen | list",
			}),
			account: accountParam(),
			project: Type.Optional(Type.String({ description: "项目路径 (例如 'my-proj')" })),
			ref: Type.Optional(Type.String({ description: "工单引用 (例如 'proj#12')" })),
			title: Type.Optional(Type.String({ description: "工单标题" })),
			description: Type.Optional(Type.String({ description: "工单正文 markdown" })),
			descriptionMode: Type.Optional(
				StringEnum(["replace", "append"], {
					description:
						'update: 正文写入模式。"replace"(默认)=整篇覆盖；"append"=先读当前正文再追加（用空行分隔，非原子读改写）。不传 descriptionMode 时行为与旧版完全一致',
				})
			),
			parentRef: Type.Optional(
				Type.String({ description: "create: 直挂的父工单引用 (自动建立 Spec 1 Sub Issues)" })
			),
			tree: Type.Optional(
				Type.Boolean({ description: "get: 是否递归提取该工单的全部子工单树 (默认 false)" })
			),
			subIssues: Type.Optional(
				Type.Array(
					Type.Object({
						title: Type.String({ description: "子工单标题" }),
						description: Type.Optional(Type.String({ description: "子工单正文" })),
					}),
					{ description: "create: 批量为当前工单派生挂载的子工单列表" }
				)
			),
			refs: Type.Optional(Type.Array(Type.String(), { description: "close: 批量关闭的工单列表" })),
			comment: Type.Optional(Type.String({ description: "close/reopen: 流转留痕评论" })),
			closeMap: Type.Optional(
				Type.Boolean({ description: "close: 允许关闭 wayfinder:map 主地图而不触发复活" })
			),
			state: Type.Optional(Type.String({ description: "list: 状态过滤 ('Open'/'Closed')" })),
			query: Type.Optional(Type.String({ description: "list: 额外 OneDev 查询语法" })),
			limit: Type.Optional(
				Type.Number({ description: "list: 最大返回条数 (默认 50)", default: 50 })
			),
			offset: Type.Optional(
				Type.Number({
					description:
						"list: 0-based offset for single-page windowing (when provided, bypasses continuation loop; count is clamped to <=100)",
				})
			),
			verbose: verboseParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "create": {
						if (!params.project || !params.title) {
							return "error: action=create requires project + title";
						}
						const proj = await projectsOps.resolveProject(cli, params.project);
						const created = await createIssue(cli, {
							projectId: proj.id,
							title: params.title,
							description: params.description,
						});
						const currentRef = `${proj.path}#${created.number}`;
						let parentLinked = false;
						if (params.parentRef) {
							try {
								await addLink(cli, {
									source: params.parentRef,
									target: currentRef,
									specId: 1,
									defaultProject: proj.path,
								});
								parentLinked = true;
							} catch (e) {
								console.warn(`[onedev_issue] Failed to link parent ${params.parentRef}:`, e);
							}
						}
						const generatedSubs: Array<{ ref: string; title: string }> = [];
						if (params.subIssues && params.subIssues.length > 0) {
							for (const sub of params.subIssues) {
								try {
									const subCreated = await createIssue(cli, {
										projectId: proj.id,
										title: sub.title,
										description: sub.description,
									});
									const subRef = `${proj.path}#${subCreated.number}`;
									await addLink(cli, {
										source: currentRef,
										target: subRef,
										specId: 1,
										defaultProject: proj.path,
									});
									generatedSubs.push({ ref: subRef, title: sub.title });
								} catch (err) {
									console.warn(`[onedev_issue] Failed to create sub-issue ${sub.title}:`, err);
								}
							}
						}
						return JSON.stringify(
							{
								...created,
								project: proj.path,
								parentRef: params.parentRef ?? null,
								parentLinked,
								...(generatedSubs.length > 0 ? { subIssues: generatedSubs } : {}),
							},
							null,
							2
						);
					}
					case "get": {
						if (!params.ref) return "error: action=get requires ref";
						const full = await getIssue(cli, params.ref, params.project);
						const brief = briefIssue(full, { project: params.project });
						const op = await issueOpBrief(cli, full, { projectPath: params.project });
						let treeData: unknown = undefined;
						if (params.tree) {
							try {
								const links = await listLinks(cli, {
									ref: params.ref,
									defaultProject: params.project,
								});
								const childLinks = links.filter((l) => l.specId === 1 && l.sourceId === full.id);
								const children = await Promise.all(
									childLinks.map(async (l) => {
										try {
											const childIssue = await cli.get<Issue>(`/issues/${l.targetId}`);
											const childBrief = briefIssue(childIssue);
											return {
												ref: childBrief.urlHint,
												number: childBrief.number,
												state: childBrief.state,
												title: childBrief.title,
											};
										} catch {
											return { id: l.targetId, status: "fetch_failed" };
										}
									})
								);
								treeData = {
									ref: op.ref,
									title: full.title,
									state: full.state,
									subIssuesCount: children.length,
									subIssues: children,
								};
							} catch (e) {
								treeData = { error: `Failed to load sub-issue tree: ${String(e)}` };
							}
						}
						if (!params.verbose) {
							return JSON.stringify(
								{
									...brief,
									ref: op.ref,
									urlHint: op.urlHint,
									webUrl: op.webUrl,
									oneLiner: op.oneLiner,
									fields: full.fields,
									...(treeData ? { tree: treeData } : {}),
								},
								null,
								2
							);
						}
						return JSON.stringify({ ...full, ...(treeData ? { tree: treeData } : {}) }, null, 2);
					}
					case "close": {
						const cfg = stateConfig();
						const candidates = stateCandidateNames([...cfg.closedStates, cfg.reopenState]);
						const targets = params.refs ?? (params.ref ? [params.ref] : []);
						if (targets.length === 0) return "error: action=close requires ref or refs:[]";
						const r = await closeIssue(cli, targets, {
							comment: params.comment,
							defaultProject: params.project,
							closedStates: cfg.closedStates,
							stateCandidates: candidates,
							closeMap: params.closeMap,
							reopenState: cfg.reopenState,
						});
						return JSON.stringify(r, null, 2);
					}
					case "reopen": {
						if (!params.ref) return "error: action=reopen requires ref";
						const cfg = stateConfig();
						const candidates = stateCandidateNames([...cfg.closedStates, cfg.reopenState]);
						const r = await reopenIssue(cli, params.ref, params.comment, params.project, {
							reopenState: cfg.reopenState,
							stateCandidates: candidates,
						});
						return JSON.stringify(r, null, 2);
					}
					case "update": {
						if (!params.ref) return "error: action=update requires ref";
						const r = await updateIssue(
							cli,
							params.ref,
							{
								title: params.title,
								description: params.description,
								// pi-onedev#92：能力(a)与可达性(b)的接线段——不传则仍是 replace。
								descriptionMode: params.descriptionMode,
							},
							params.project
						);
						return JSON.stringify(r, null, 2);
					}
					case "list": {
						const { issues, hint } = await listIssuesDetailed(cli, {
							project: params.project,
							state: params.state,
							query: params.query,
							limit: params.limit,
							offset: params.offset,
						});
						const { briefs, hint: urlHintHint } = await briefGlobalIssues(
							cli,
							issues,
							params.project ?? null
						);
						const hints = [hint, urlHintHint].filter((h): h is string => Boolean(h));
						return JSON.stringify(
							{
								total: briefs.length,
								issues: briefs,
								...(hints.length > 0 ? { hint: hints.join("；") } : {}),
							},
							null,
							2
						);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
