/**
 * 工具注册：`onedev_links`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * add / list / remove（#2 batch + #4 foolproof）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as linksOps from "../links.js";
import { StringEnum, accountParam, projectScopeParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerLinksTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_links: add / list / remove  (#2 batch + #4 foolproof)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_links",
		label: "OneDev Issue Links",
		description:
			"onedev_links(action[, ...]) — OneDev issue 链接：add（source,target[,specId] 或批量 links:[]）/ list（ref）/ remove（linkId）。触发：建父子/相关关系、查 issue 关系网。关键契约：stock 仅 spec 1=Sub Issues（source=父侧 1:N）、2=Related（对称）；specId>2 = 实例定制——真实 id/方向以各仓 docs/agents/issue-tracker.md 为准，**勿硬编码**（无 stock Blocks spec）。批量返 {total,succeeded,failed,results}。失败：结构化信封按 code 分支。",
		promptSnippet: "OneDev links: add / list / remove (batch-aware, foolproof)",
		parameters: Type.Object({
			action: StringEnum(["add", "list", "remove"], { description: "Links action" }),
			ref: Type.Optional(Type.String({ description: "list: issue reference" })),
			project: projectScopeParam(),
			source: Type.Optional(
				Type.String({ description: "add: source issue ref (parent side) single" })
			),
			target: Type.Optional(Type.String({ description: "add: target issue ref single" })),
			specId: Type.Optional(
				Type.Number({
					description:
						'add: link spec id (stock: 1="Sub Issues", 2="Related"; >2 = instance-customized, see docs/agents/issue-tracker.md) single',
				})
			),
			linkId: Type.Optional(Type.Number({ description: "remove: link id from list" })),
			account: accountParam(),
			links: Type.Optional(
				Type.Array(
					Type.Object({
						source: Type.String({ description: "source issue ref (parent side)" }),
						target: Type.String({ description: "target issue ref" }),
						specId: Type.Optional(Type.Number({ description: "spec id, default 1" })),
					}),
					{ description: "batch add: links:[{source,target,specId?}] (batch-aware)" }
				)
			),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "add": {
						if (params.links && params.links.length > 0) {
							const batch = await linksOps.addLinksBatch(cli, params.links, params.project);
							return JSON.stringify(
								{
									batch: true,
									...batch,
									hint:
										batch.failed > 0
											? `成功 ${batch.succeeded}/${batch.total}，失败 ${batch.failed}：常见原因：Sub Issues 1:N 已有父节点请用 Related(2)`
											: `批量链接成功 ${batch.succeeded}/${batch.total}`,
								},
								null,
								2
							);
						}
						if (!params.source || !params.target)
							return "error: action=add requires source + target (或批量 links:[{source,target}])";
						const r = await linksOps.addLink(cli, {
							source: params.source,
							target: params.target,
							specId: params.specId,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					case "list": {
						if (!params.ref) return "error: action=list requires ref";
						const r = await linksOps.listLinks(cli, {
							ref: params.ref,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					case "remove": {
						if (params.linkId === undefined) return "error: action=remove requires linkId";
						await linksOps.removeLink(cli, params.linkId);
						return JSON.stringify({ removed: params.linkId }, null, 2);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
