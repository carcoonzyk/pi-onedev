/**
 * 工具注册：`onedev_comments`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * add / list（#2 batch）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as commentsOps from "../comments.js";
import { StringEnum, accountParam, projectScopeParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerCommentsTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_comments: add / list  (#2 batch)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_comments",
		label: "OneDev Comments",
		description:
			"onedev_comments(action[, ...]) — OneDev issue 评论：add（单条或批量 comments:[]）/ list（ref[, limit]）。触发：补讨论、读 issue 讨论串。关键契约：批量返 {total,succeeded,failed,results}；以登录账号身份发布；裸引用（#12/12）需配 project 参数。失败：结构化信封按 code 分支。",
		promptSnippet: "OneDev comments: add / list (batch-aware)",
		parameters: Type.Object({
			action: StringEnum(["add", "list"], { description: "Comments action" }),
			ref: Type.Optional(
				Type.String({ description: 'issue reference: "projectPath#12" (single add/list)' })
			),
			project: projectScopeParam(),
			content: Type.Optional(Type.String({ description: "add: comment body (markdown) single" })),
			limit: Type.Optional(Type.Number({ description: "list: max comments", default: 50 })),
			account: accountParam(),
			comments: Type.Optional(
				Type.Array(
					Type.Object({
						ref: Type.String({ description: "issue ref" }),
						content: Type.String({ description: "comment body" }),
					}),
					{
						description:
							"batch add: comments:[{ref,content}] (batch-aware, single ref+content still works)",
					}
				)
			),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				if (params.action === "add") {
					if (params.comments && params.comments.length > 0) {
						const batch = await commentsOps.addCommentsBatch(cli, params.comments, params.project);
						return JSON.stringify(
							{
								batch: true,
								...batch,
								hint:
									batch.failed > 0
										? `成功 ${batch.succeeded}/${batch.total}，失败 ${batch.failed}`
										: `批量评论成功 ${batch.succeeded}/${batch.total}`,
							},
							null,
							2
						);
					}
					if (!params.ref)
						return "error: action=add requires ref (或批量 comments:[{ref,content}])";
					if (!params.content) return "error: action=add requires content";
					const r = await commentsOps.addComment(cli, {
						ref: params.ref,
						content: params.content,
						defaultProject: params.project,
					});
					return JSON.stringify(r, null, 2);
				}
				if (!params.ref) return "error: action=list requires ref";
				const r = await commentsOps.listComments(cli, {
					ref: params.ref,
					limit: params.limit,
					defaultProject: params.project,
				});
				return JSON.stringify(r, null, 2);
			});
		},
	});
}
