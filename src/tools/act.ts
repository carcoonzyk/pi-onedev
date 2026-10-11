/**
 * 工具注册：`onedev_act`（Tier-2 统一聚合工具）。
 * 聚合次要/运维型动作：
 *   - claim: 认领工单（防竞争：写前复查 + 写后回读校验）
 *   - link: 关系网添加/移除/列表（Spec 2 Related / Spec 3 Blocks 等）
 *   - pulls: PR 列表与详情
 *   - builds: CI 构建状态与日志流抓取
 *   - iterations: 看板迭代周期与进度
 *   - projects: 查找项目、获取 cloneUrl 或创建项目
 *   - search: 复杂 DSL 语法搜索
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as assigneesOps from "../assignees.js";
import * as buildsOps from "../builds.js";
import * as contextOps from "../context.js";
import * as iterationsOps from "../iterations.js";
import * as linksOps from "../links.js";
import * as projectsOps from "../projects.js";
import * as pullsOps from "../pulls.js";
import * as searchOps from "../search.js";
import { StringEnum, accountParam, projectScopeParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerActTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_act",
		label: "OneDev Act",
		description:
			"onedev_act(action[, ...]) — OneDev 统一运维与平台操作。action: claim | link | pulls | builds | iterations | projects | search。聚合低频与次要运维接口，释放顶层命名空间。",
		promptSnippet:
			"OneDev secondary action aggregator (claim/link/pulls/builds/iterations/projects/search)",
		parameters: Type.Object({
			action: StringEnum(
				["claim", "link", "pulls", "builds", "iterations", "projects", "search", "context"],
				{
					description:
						"Act action: claim | link | pulls | builds | iterations | projects | search | context",
				}
			),
			contextAction: Type.Optional(
				StringEnum(["whoami", "health", "config"], {
					description: "context: 子动作 whoami | health | config",
				})
			),
			account: accountParam(),
			project: projectScopeParam(),
			ref: Type.Optional(Type.String({ description: "工单/项目引用" })),
			// claim 参数
			user: Type.Optional(
				Type.String({ description: "claim: 指定认领者用户名 (默认当前登录账号)" })
			),
			// link 参数
			linkAction: Type.Optional(
				StringEnum(["add", "list", "remove"], { description: "link: 子动作 add | list | remove" })
			),
			source: Type.Optional(
				Type.String({ description: "link add: source 工单引用 (阻塞者/父侧)" })
			),
			target: Type.Optional(
				Type.String({ description: "link add: target 工单引用 (被阻塞者/子侧)" })
			),
			specId: Type.Optional(
				Type.Number({ description: "link add: specId (1=Sub, 2=Related, 3=Blocks)", default: 1 })
			),
			linkId: Type.Optional(Type.Number({ description: "link remove: 关系链接 ID" })),
			// PR 参数
			pullId: Type.Optional(Type.Number({ description: "pulls get: PR ID" })),
			// 构建参数
			buildId: Type.Optional(Type.Number({ description: "builds get/logs: 构建 ID" })),
			buildLogs: Type.Optional(
				Type.Boolean({ description: "builds: 是否抓取构建日志流 (默认 false)" })
			),
			// 迭代参数
			iterationId: Type.Optional(Type.Number({ description: "iterations get: 迭代 ID" })),
			// 项目参数
			name: Type.Optional(Type.String({ description: "projects create: 项目名称" })),
			description: Type.Optional(Type.String({ description: "projects create: 项目描述" })),
			// 搜索与通用查询
			query: Type.Optional(Type.String({ description: "search/pulls/builds: 查询语法过滤字符串" })),
			limit: Type.Optional(Type.Number({ description: "列表查询最大条数 (默认 50)", default: 50 })),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "claim": {
						if (!params.ref) return "error: action=claim requires ref";
						const r = await assigneesOps.claimIssue(cli, {
							ref: params.ref,
							user: params.user,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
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
								specId: params.specId,
								defaultProject: params.project,
							});
							return JSON.stringify(r, null, 2);
						}
						if (sub === "list") {
							if (!params.ref) return "error: link list requires ref";
							const r = await linksOps.listLinks(cli, {
								ref: params.ref,
								defaultProject: params.project,
							});
							return JSON.stringify(r, null, 2);
						}
						if (sub === "remove") {
							if (!params.linkId) return "error: link remove requires linkId";
							await linksOps.removeLink(cli, params.linkId);
							return JSON.stringify({ success: true, removedLinkId: params.linkId }, null, 2);
						}
						return `unknown linkAction: ${String(sub)}`;
					}
					case "pulls": {
						if (params.pullId !== undefined) {
							const r = await pullsOps.getPull(cli, params.pullId);
							return JSON.stringify(r, null, 2);
						}
						const r = await pullsOps.listPulls(cli, {
							query: params.query,
							limit: params.limit,
						});
						return JSON.stringify(r, null, 2);
					}
					case "builds": {
						if (params.buildId !== undefined) {
							if (params.buildLogs) {
								const r = await buildsOps.getBuildLogs(cli, params.buildId);
								return JSON.stringify(r, null, 2);
							}
							const r = await buildsOps.getBuild(cli, params.buildId);
							return JSON.stringify(r, null, 2);
						}
						const r = await buildsOps.listBuilds(cli, {
							query: params.query,
							limit: params.limit,
						});
						return JSON.stringify(r, null, 2);
					}
					case "iterations": {
						if (params.iterationId !== undefined) {
							const r = await iterationsOps.getIteration(cli, params.iterationId);
							return JSON.stringify(iterationsOps.briefIteration(r), null, 2);
						}
						if (!params.project) return "error: iterations list requires project";
						const r = await iterationsOps.listIterations(cli, {
							project: params.project,
							limit: params.limit,
						});
						return JSON.stringify(r, null, 2);
					}
					case "context": {
						const sub = (params.contextAction as string | undefined) ?? "whoami";
						if (sub === "config") {
							return JSON.stringify(contextOps.configReport(params.account), null, 2);
						}
						if (sub === "health") {
							return JSON.stringify(await contextOps.health(cli), null, 2);
						}
						return JSON.stringify(await contextOps.whoami(cli), null, 2);
					}
					case "projects": {
						if (params.name) {
							const r = await projectsOps.createProject(cli, {
								name: params.name,
								description: params.description,
							});
							return JSON.stringify(r, null, 2);
						}
						if (params.ref) {
							const r = await projectsOps.getProject(cli, params.ref);
							return JSON.stringify(r, null, 2);
						}
						const r = await projectsOps.listProjects(cli, { limit: params.limit });
						return JSON.stringify(r, null, 2);
					}
					case "search": {
						if (!params.query) return "error: action=search requires query";
						const r = await searchOps.searchIssues(cli, {
							q: params.query,
							project: params.project,
							limit: params.limit,
						});
						return JSON.stringify(r, null, 2);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
